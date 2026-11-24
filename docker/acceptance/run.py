#!/usr/bin/env python3
"""Drives a real loan through the real browser panel with two signers in Docker.

Passwords go to real terminals, as they would for a person. Nothing secret is printed.
Usage: run.py up | down | join SCENARIO | fund SCENARIO | drive SCENARIO TARGET_PHASE [--until-step TEXT]
"""
import json, os, pty, re, secrets, select, signal, subprocess, sys, threading, time, urllib.request
from pathlib import Path

ROOT = Path(__file__).resolve().parents[2]
BASE = ROOT / '.local/acceptance'
SSH = BASE / 'ssh'
SECRETS = BASE / 'secrets.json'
LOGS = BASE / 'logs'
COMPOSE = ['docker', 'compose', '-f', str(ROOT / 'docker/compose.yml')]
ROLES = {'cosigner': 2221, 'lender': 2222}
CONTAINER = {r: f'sicara-acceptance-{r}-1' for r in ROLES}
RELAY_PORT = 43300
FUNDING_ZATS = 21_130_000
ORIGIN = 'http://127.0.0.1:3000'


def log(message):
    print(f'[{time.strftime("%H:%M:%S")}] {message}', flush=True)


def env_value(path, name):
    for line in (ROOT / path).read_text().splitlines():
        if line.startswith(name + '='):
            return line.split('=', 1)[1].strip().strip('"\'')
    return None


def base_env():
    env = dict(os.environ)
    env['SICARA_TATUM_API_KEY'] = env_value('.env', 'SICARA_TATUM_API_KEY') or ''
    return env


def load_secrets():
    return json.loads(SECRETS.read_text()) if SECRETS.exists() else {}


def save_secrets(value):
    BASE.mkdir(mode=0o700, parents=True, exist_ok=True)
    SECRETS.write_text(json.dumps(value))
    SECRETS.chmod(0o600)


def password(profile):
    s = load_secrets()
    if profile not in s.setdefault('passwords', {}):
        s['passwords'][profile] = secrets.token_hex(24)
        save_secrets(s)
    return s['passwords'][profile]


class Terminal:
    """One command on a real terminal, answering prompts as a person would."""

    def __init__(self, argv, name, answers, env=None, cwd=ROOT):
        LOGS.mkdir(mode=0o700, parents=True, exist_ok=True)
        self.name, self.answers, self.buf, self.sent = name, answers, '', set()
        self.log = open(LOGS / f'{name}.log', 'a')
        self.pid, self.fd = pty.fork()
        if self.pid == 0:
            os.chdir(cwd)
            os.execvpe(argv[0], argv, env or base_env())
        self.code = None
        self.thread = threading.Thread(target=self._pump, daemon=True)
        self.thread.start()

    def _pump(self):
        while True:
            try:
                ready, _, _ = select.select([self.fd], [], [], 1)
                if ready:
                    data = os.read(self.fd, 8192)
                    if not data:
                        break
                    text = data.decode('utf8', 'replace')
                    self.buf += text
                    self.log.write(text)
                    self.log.flush()
                for pattern, reply in self.answers:
                    if pattern in self.sent or not re.search(pattern, self.buf):
                        continue
                    value = reply() if callable(reply) else reply
                    if value is None:
                        continue
                    self.sent.add(pattern)
                    os.write(self.fd, value.encode() + b'\r')
            except OSError:
                break

    def alive(self):
        if self.code is not None:
            return False
        pid, status = os.waitpid(self.pid, os.WNOHANG)
        if pid:
            self.code = os.waitstatus_to_exitcode(status)
            return False
        return True

    def wait(self, timeout):
        end = time.time() + timeout
        while time.time() < end:
            if not self.alive():
                time.sleep(0.5)
                return self.code
            time.sleep(0.5)
        raise TimeoutError(f'{self.name} did not finish. Last output: {self.buf[-400:]}')

    def wait_for(self, pattern, timeout):
        end = time.time() + timeout
        while time.time() < end:
            if re.search(pattern, self.buf):
                return
            if not self.alive():
                raise RuntimeError(f'{self.name} stopped ({self.code}): {self.buf[-400:]}')
            time.sleep(0.5)
        raise TimeoutError(f'{self.name} never showed {pattern}: {self.buf[-400:]}')

    def stop(self):
        if self.alive():
            os.kill(self.pid, signal.SIGINT)
            for _ in range(40):
                if not self.alive():
                    return
                time.sleep(0.5)
            os.kill(self.pid, signal.SIGTERM)


def in_container(role, argv):
    return ['docker', 'exec', '-it', '-u', 'signer', '-w', '/app', CONTAINER[role], *argv]


def node_script(role, script, *args):
    argv = ['node', '--import', 'tsx', f'cli/{script}', *args]
    return in_container(role, argv) if role in ROLES else argv


def write_in_container(role, path, text):
    subprocess.run(['docker', 'exec', '-i', '-u', 'signer', CONTAINER[role], 'sh', '-c', f'umask 077 && cat > {path}'], input=text.encode(), check=True)


def run_quiet(argv, **kw):
    return subprocess.run(argv, check=True, stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL, **kw)


def forward_args(local, remote):
    args = []
    for port in local:
        args += ['-L', f'{port}:127.0.0.1:{port}']
    for port in remote:
        args += ['-R', f'{port}:127.0.0.1:{port}']
    return args


def tunnels():
    plan = json.loads(subprocess.check_output(['node', '--import', 'tsx', 'docker/acceptance/plan.ts'], cwd=ROOT))
    common = ['-N', '-o', 'ExitOnForwardFailure=yes', '-o', 'ServerAliveInterval=15', '-o', 'StrictHostKeyChecking=accept-new']
    pids, procs = {}, {}
    # Recreated containers can come back with new host keys.
    (SSH / 'known').unlink(missing_ok=True)
    for role, port in ROLES.items():
        local = [t['port'] for t in plan['client'] if t['peer'] == role]
        remote = [t['port'] for t in plan[role] if t['peer'] == 'client'] + [RELAY_PORT]
        p = subprocess.Popen(['ssh', *common, '-o', f'UserKnownHostsFile={SSH}/known', '-i', str(SSH / 'id'), '-p', str(port), 'signer@127.0.0.1', *forward_args(local, remote)], stdout=subprocess.DEVNULL, stderr=open(LOGS / f'tunnel-{role}.log', 'a'), start_new_session=True)
        pids[role], procs[role] = p.pid, p
    local = [t['port'] for t in plan['cosigner'] if t['peer'] == 'lender']
    remote = [t['port'] for t in plan['lender'] if t['peer'] == 'cosigner']
    subprocess.run(['docker', 'exec', '-d', '-u', 'signer', CONTAINER['cosigner'], 'ssh', *common, '-i', '/home/signer/.ssh/peer', 'signer@lender', *forward_args(local, remote)], check=True)
    (BASE / 'tunnels.json').write_text(json.dumps(pids))
    time.sleep(3)
    for role, p in procs.items():
        if p.poll() is not None:
            raise RuntimeError(f'Tunnel to {role} stopped; see its log.')
    log('Real SSH tunnels are up between all three machines.')


def stop_tunnels():
    path = BASE / 'tunnels.json'
    if path.exists():
        for pid in json.loads(path.read_text()).values():
            try:
                os.kill(pid, signal.SIGTERM)
            except ProcessLookupError:
                pass
        path.unlink()


def up():
    LOGS.mkdir(mode=0o700, parents=True, exist_ok=True)
    SSH.mkdir(mode=0o700, parents=True, exist_ok=True)
    subprocess.run([*COMPOSE, 'up', '-d', '--no-build'], check=True, env=base_env(), stdout=subprocess.DEVNULL)
    if not (SSH / 'id').exists():
        run_quiet(['ssh-keygen', '-q', '-t', 'ed25519', '-N', '', '-f', str(SSH / 'id')])
    host_public = (SSH / 'id.pub').read_text()
    subprocess.run(['docker', 'exec', '-u', 'signer', CONTAINER['cosigner'], 'sh', '-c', 'mkdir -p -m 700 ~/.ssh && test -f ~/.ssh/peer || ssh-keygen -q -t ed25519 -N "" -f ~/.ssh/peer'], check=True)
    peer_public = subprocess.check_output(['docker', 'exec', '-u', 'signer', CONTAINER['cosigner'], 'cat', '/home/signer/.ssh/peer.pub']).decode()
    rpc = env_value('contracts/.env', 'SEPOLIA_RPC_URL')
    host_rpc = BASE / 'rpc-url'
    host_rpc.write_text(rpc)
    host_rpc.chmod(0o600)
    for role in ROLES:
        subprocess.run(['docker', 'exec', '-u', 'signer', CONTAINER[role], 'sh', '-c', 'mkdir -p -m 700 ~/.ssh'], check=True)
        write_in_container(role, '/home/signer/.ssh/authorized_keys', host_public + (peer_public if role == 'lender' else ''))
        write_in_container(role, '/home/signer/rpc-url', rpc)
        subprocess.run(['docker', 'exec', '-u', 'signer', CONTAINER[role], 'sh', '-c', 'chmod 600 ~/.ssh/authorized_keys'], check=True)
    time.sleep(2)
    tunnels()
    wallets()
    start_app()


def wallets():
    s = load_secrets()
    if 'wallets' not in s:
        s['wallets'] = ['0x' + secrets.token_hex(32), '0x' + secrets.token_hex(32)]
        save_secrets(s)
    keys = BASE / 'wallet-keys.json'
    keys.write_text(json.dumps(s['wallets']))
    keys.chmod(0o600)
    if not (BASE / 'wallet-signer.pid').exists():
        out = open(LOGS / 'wallet-signer.log', 'a')
        p = subprocess.Popen(['node', str(ROOT / 'docker/acceptance/wallet-signer.cjs'), str(ROOT), str(keys), str(BASE / 'rpc-url'), str(BASE / 'wallet-init.js')], stdout=out, stderr=out, start_new_session=True)
        (BASE / 'wallet-signer.pid').write_text(str(p.pid))
        time.sleep(3)
    funder = """const {Wallet,JsonRpcProvider,parseEther,formatEther}=require('ethers');(async()=>{const p=new JsonRpcProvider(process.env.SEPOLIA_RPC_URL),w=new Wallet(process.env.SEPOLIA_PRIVATE_KEY,p),keys=JSON.parse(require('fs').readFileSync(process.argv[1],'utf8'));for(const k of keys){const a=new Wallet(k).address,b=await p.getBalance(a);if(b<parseEther('0.002')){const t=await w.sendTransaction({to:a,value:parseEther('0.004')});await t.wait();}console.log(a,formatEther(await p.getBalance(a)));}console.log('operator',formatEther(await p.getBalance(w.address)));})().catch(e=>{console.log('funding failed');process.exit(1);})"""
    subprocess.run(['node', '--env-file=.env', '-e', funder, str(keys)], cwd=ROOT / 'contracts', check=True)


def start_app():
    if (BASE / 'app.pid').exists():
        return
    out = open(LOGS / 'next.log', 'a')
    p = subprocess.Popen([sys.executable, '-c', 'import os,sys;os.execvp(sys.argv[1],sys.argv[1:])', 'node', 'node_modules/next/dist/bin/next', 'dev', '--hostname', '127.0.0.1', '--port', '3000'], cwd=ROOT, env={**os.environ, 'SICARA_LOCAL_CLIENT_UI': '1', 'NODE_ENV': 'development'}, stdout=out, stderr=out, start_new_session=True)
    (BASE / 'app.pid').write_text(str(p.pid))
    for _ in range(90):
        try:
            urllib.request.urlopen(ORIGIN, timeout=3)
            log('App is up.')
            return
        except Exception:
            time.sleep(2)
    raise RuntimeError('App did not start')


def down():
    for name in ['app.pid', 'wallet-signer.pid']:
        path = BASE / name
        if path.exists():
            try:
                os.killpg(int(path.read_text()), signal.SIGTERM)
            except ProcessLookupError:
                pass
            path.unlink()
    stop_tunnels()
    subprocess.run(['agent-browser', '--session', 'acc', 'close'], stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL)
    subprocess.run([*COMPOSE, 'down', '-v', '--remove-orphans'], check=True, env=base_env(), stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL)
    log('Containers, vault volumes and tunnels removed.')


def profile_of(scenario, role):
    return f'acc-{scenario}-client' if role == 'client' else f'acc-{scenario}'


def vault_path(scenario, role):
    return (ROOT if role == 'client' else Path('/app')) / '.local/companion' / profile_of(scenario, role)


def ensure_vault(scenario, role):
    profile = profile_of(scenario, role)
    pw = password(f'{role}:{profile}')
    backup = str(vault_path(scenario, role) / 'backup.vault') if role == 'client' else f'/app/.local/companion/{profile}-backup.vault'
    exists = (vault_path(scenario, role) / 'root.vault').exists() if role == 'client' else subprocess.run(['docker', 'exec', CONTAINER[role], 'test', '-f', f'/app/.local/companion/{profile}/root.vault']).returncode == 0
    if exists:
        return
    t = Terminal(node_script(role, 'companion.ts', 'setup', profile), f'{scenario}-{role}-setup', [(r'New password', pw), (r'Repeat password', pw)])
    if t.wait(120) != 0:
        raise RuntimeError(f'Vault setup failed for {role}: {t.buf[-300:]}')
    t = Terminal(node_script(role, 'companion.ts', 'backup', backup, profile), f'{scenario}-{role}-backup', [(r'vault password', pw)])
    if t.wait(120) != 0:
        raise RuntimeError(f'Backup failed for {role}: {t.buf[-300:]}')


def join(scenario):
    meta = BASE / f'{scenario}.json'
    if meta.exists():
        log(f'{scenario}: already joined.')
        return
    for role in ['client', *ROLES]:
        ensure_vault(scenario, role)
    relay = subprocess.Popen(['node', '--import', 'tsx', 'cli/relay.ts', str(RELAY_PORT)], cwd=ROOT, stdout=subprocess.PIPE, stderr=subprocess.STDOUT, text=True)
    invite = None
    try:
        for line in relay.stdout:
            if re.fullmatch(r'[A-Za-z0-9_-]{80,}\s*', line):
                invite = line.strip()
                break
        if not invite:
            raise RuntimeError('Relay gave no invite')
        codes = {}
        def code_for(role):
            def reply():
                t = terms[role]
                found = re.search(r'([a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{4})', t.buf)
                if found:
                    codes[role] = found.group(1)
                if len(codes) == 3 and len(set(codes.values())) == 1:
                    return 'SAME'
                return None
            return reply
        terms = {}
        for role in ['client', *ROLES]:
            profile = profile_of(scenario, role)
            terms[role] = Terminal(node_script(role, 'join.ts', profile, role, invite), f'{scenario}-{role}-join', [(r'Unlock your', password(f'{role}:{profile}')), (r'Type SAME', code_for(role))])
        for role, t in terms.items():
            if t.wait(420) != 0:
                raise RuntimeError(f'{role} join failed: {t.buf[-500:]}')
        loan = re.search(r'Keys created for loan ([a-f0-9]{32})', terms['client'].buf).group(1)
        meta.write_text(json.dumps({'loan': loan, 'rosterCode': codes['client'], 'joinedAt': time.time()}))
        log(f'{scenario}: three machines created keys for loan {loan}. Roster code matched everywhere.')
    finally:
        relay.send_signal(signal.SIGINT)
        relay.wait(timeout=20)


def loan_of(scenario):
    return json.loads((BASE / f'{scenario}.json').read_text())['loan']


class Services:
    def __init__(self, scenario):
        self.scenario, self.loan, self.terms = scenario, loan_of(scenario), {}

    def participant(self, role):
        profile = profile_of(self.scenario, role)
        config = str(vault_path(self.scenario, role) / 'loans' / self.loan / 'participant.json')
        rpc = str(BASE / 'rpc-url') if role == 'client' else '/home/signer/rpc-url'
        t = Terminal(node_script(role, 'participant.ts', profile, config, '--rpc-file', rpc), f'{self.scenario}-{role}-participant', [(r'Unlock your', password(f'{role}:{profile}'))])
        self.terms[role] = t
        return t

    def start(self):
        # A failed start can leave a signer running in its container, holding its ports.
        for role in ROLES:
            subprocess.run(['docker', 'exec', CONTAINER[role], 'pkill', '-INT', '-f', 'private-participant'], stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL)
            for _ in range(40):
                if subprocess.run(['docker', 'exec', CONTAINER[role], 'pgrep', '-f', 'private-participant'], stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL).returncode != 0:
                    break
                time.sleep(0.5)
        for role in ['cosigner', 'lender', 'client']:
            self.participant(role).wait_for(r'participant is unlocked', 60)
        profile = profile_of(self.scenario, 'client')
        args = ['node', '--env-file-if-exists=.env', '--env-file-if-exists=contracts/.env', '--import', 'tsx', 'cli/run.ts', 'start', profile, '--acceptance-test']
        run = Terminal(args, f'{self.scenario}-run', [(r'Unlock your client', password(f'client:{profile}'))])
        run.wait_for(r'is ready', 90)
        self.terms['run'] = run
        log(f'{self.scenario}: signers and loan service are running.')

    def stop_participant(self, role):
        if role in ROLES:
            subprocess.run(['docker', 'exec', CONTAINER[role], 'pkill', '-INT', '-f', 'private-participant'], stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL)
        self.terms[role].stop()

    def stop(self):
        for name in ['run', 'client', 'lender', 'cosigner']:
            if name in self.terms:
                if name in ROLES:
                    self.stop_participant(name)
                else:
                    self.terms[name].stop()
        log(f'{self.scenario}: services stopped.')


def status():
    req = urllib.request.Request('http://127.0.0.1:43120/status', headers={'Origin': ORIGIN})
    return json.load(urllib.request.urlopen(req, timeout=10))['journey']


def ab(*args, timeout=60):
    r = subprocess.run(['agent-browser', '--session', 'acc', *args], capture_output=True, text=True, timeout=timeout)
    return r.stdout.strip()


def js(code):
    out = ab('eval', code)
    try:
        return json.loads(out)
    except ValueError:
        return out


def click(text, scope='document'):
    return js("(()=>{const x=[...%s.querySelectorAll('button')].filter(e=>!e.disabled).find(e=>e.innerText.trim().startsWith(%s));if(x){x.scrollIntoView({block:'center'});x.click();return true;}return false;})()" % (scope, json.dumps(text))) is True


def has(text):
    return js("(()=>!![...document.querySelectorAll('button')].find(e=>e.innerText.trim().startsWith(%s)))()" % json.dumps(text)) is True


def panel_open():
    return js("!!document.querySelector('[aria-label=\"Your loan\"]')") is True


def open_browser():
    ab('--init-script', str(BASE / 'wallet-init.js'), 'open', ORIGIN + '/', timeout=120)
    time.sleep(6)
    if has('Connect wallet') and not js("(()=>[...document.querySelectorAll('button')].some(e=>e.getAttribute('aria-label')==='Manage Sepolia and Zcash wallets'&&/0x/.test(e.innerText)))()"):
        click('Connect wallet')
    js("(()=>{const m=[...document.querySelectorAll('button')].find(e=>e.getAttribute('aria-label')==='Manage Sepolia and Zcash wallets');m&&m.click();return 1;})()")
    time.sleep(2)
    click('Browser wallet')
    time.sleep(3)
    close_dialog()
    time.sleep(1)


def close_dialog():
    js("(()=>{const x=document.querySelector('[role=dialog] button[aria-label=\"Close dialog\"]');x&&x.click();return 1;})()")


def ensure_panel():
    # The page finds the local client by itself; a reload only helps after a long outage.
    if panel_open():
        return
    close_dialog()
    for _ in range(4):
        time.sleep(3)
        if panel_open():
            return
    ab('reload')
    time.sleep(6)


def confirm_box():
    pass


def secondary(label):
    """Recovery actions sit under Other options and take a second press to confirm."""
    js("(()=>{document.querySelectorAll('[aria-label=\"Your loan\"] details').forEach(d=>d.open=true);return 1;})()")
    time.sleep(0.5)
    if not click(label, LOAN):
        return False
    time.sleep(0.5)
    return click('Press again to confirm', LOAN)


def switch(i):
    js(f'window.__switch({i});1')
    time.sleep(1.5)


def approve(scenario, purpose):
    profile = profile_of(scenario, 'client')
    t = Terminal(['node', '--env-file-if-exists=.env', '--env-file-if-exists=contracts/.env', '--import', 'tsx', 'cli/run.ts', 'approve', profile, purpose], f'{scenario}-approve-{purpose}', [(r'Unlock your client', password(f'client:{profile}')), (r'Type [A-Z]+: ', purpose.upper())])
    if t.wait(180) != 0:
        raise RuntimeError(f'Approval failed: {t.buf[-400:]}')
    log(f'{scenario}: approved {purpose} after reviewing it in the terminal.')


# The page's own labels, as a person would read them. Waiting steps check themselves, so they have none.
PRIMARY = {
    'fund-wallet': ('Check for my payment',), 'deposit': ('Deposit collateral',), 'ready': ('Set up the loan', 'Lock collateral'),
    'borrowed': ('Repay',), 'repaid': ('Close the loan',), 'settled': ('Get my ZEC back',),
    'returned': ('Continue to the lender',), 'verification-pending': ('Try again',), 'awaiting-approval': ('I’ve approved it',),
    'defaulted': ('Sign the lender',), 'default-waiting': ('Check again',), 'recovery-sent': ('Continue the backup return',),
}
LOAN = "document.querySelector('[aria-label=\"Your loan\"]')"
BUTTONS = r"""JSON.stringify([...document.querySelectorAll('[aria-label="Your loan"] button, [role=alert]')].map(e=>[e.innerText.trim().slice(0,70),e.disabled]))"""
WALLET_LABELS = {'register': ['Approve the loan', 'Check collateral'], 'borrow': ['Borrow'], 'repay-permission': ['Allow repayment'], 'repay': ['Repay everything'], 'request-settlement': ['Request zero-debt proof'], 'settle': ['Confirm zero debt'], 'lender-permission': ['Allow the market'], 'lender-supply': ['Fund the loan'], 'lender-withdraw': ['Withdraw']}
LENDER_STAGES = {'lender-permission', 'lender-supply', 'lender-withdraw'}


def record(scenario, event, **extra):
    path = BASE / f'{scenario}-events.jsonl'
    with open(path, 'a') as f:
        f.write(json.dumps({'at': int(time.time()), 'event': event, **extra}) + '\n')


def drive(scenario, target, services, hooks=None, timeout=8 * 3600, amount='1.00', default_path=False, recover=False, signer_drill=None, source_drill=None, reconcile=False):
    hooks = hooks or {}
    end = time.time() + timeout
    last, last_click, approved, resumes, resumed_from, last_resume = None, 0, {}, 0, None, 0
    watchdog_key, watchdog_at, idle_limit = None, time.time(), 90 * 60
    while time.time() < end:
        try:
            j = status()
        except Exception as e:
            log(f'status unavailable: {e}')
            time.sleep(10)
            continue
        key = (j['phase'], (j.get('wallet') or {}).get('action', {}) and j['wallet']['action'].get('stage'), j['step'])
        if key != last:
            log(f"{scenario}: {j['phase']} | {key[1] or '-'} | {j['step'][:110]}")
            if source_drill and j['phase'] == 'verification-pending':
                source_drill.pending(j)
            if signer_drill and j['phase'] == 'borrowed':
                signer_drill.finish(j)
            if source_drill and j['phase'] == 'return-pending':
                source_drill.finish()
            record(scenario, 'state', phase=j['phase'], stage=key[1], step=j['step'])
            last = key
        if j['phase'] == target:
            return j
        # The limit is for stops in a row: moving on to any other phase is progress.
        if j['phase'] != 'blocked':
            resumes = 0
        if key != watchdog_key:
            watchdog_key, watchdog_at = key, time.time()
        elif time.time() - watchdog_at > idle_limit and j['phase'] not in ('borrowed', 'default-waiting', 'recovery-sent', 'settled'):
            raise TimeoutError(f"{scenario}: no progress for {idle_limit // 60} minutes at {key}")
        if reconcile and j['phase'] == 'ready' and ('retired' in j['step'] or 'withdrawn' in j['step']):
            reconcile = False
        # A signer that is down now means waiting: the same saved job finishes once it is back.
        if j['phase'] == 'verification-pending' and signer_drill and signer_drill.blocked(j):
            time.sleep(5)
            continue
        if j['phase'] == 'verification-pending' and reconcile:
            ensure_panel()
            confirm_box()
            if time.time() - last_resume > 120:
                secondary('Retire this attempt')
                last_resume = time.time()
            time.sleep(15)
            continue
        if j['phase'] == 'blocked' and reconcile:
            ensure_panel()
            confirm_box()
            if time.time() - last_resume > 120:
                secondary('Retire this attempt')
                last_resume = time.time()
            time.sleep(15)
            continue
        if j['phase'] == 'blocked':
            # The phase stays blocked while a resumed attempt runs; only a new stop counts.
            if not j['step'].startswith('Stopped') or j['step'] == resumed_from and time.time() - last_resume < 180:
                time.sleep(10)
                continue
            if signer_drill and signer_drill.blocked(j):
                time.sleep(10)
            elif not (signer_drill and signer_drill.stage == 'back'):
                resumes += 1
                record(scenario, 'resumed-after-stop', step=j['step'])
                if resumes > 5:
                    raise RuntimeError(f"{scenario} blocked: {j['step']}")
                time.sleep(20)
            ensure_panel()
            confirm_box()
            click('Resume', LOAN)
            resumed_from, last_resume = j['step'], time.time()
            time.sleep(15)
            continue
        hook = hooks.get(j['phase'])
        if hook and hook(j):
            time.sleep(5)
            continue
        ensure_panel()
        confirm_box()
        wallet = j.get('wallet') or {}
        if not wallet.get('address'):
            switch(0)
            click('Use this wallet to borrow')
            time.sleep(4)
            continue
        if wallet.get('lender') is None:
            switch(1)
            click('Use this wallet to lend')
            time.sleep(4)
            continue
        if j['phase'] == 'awaiting-approval':
            a = j['approval']
            # A local approval lasts 15 minutes, so a slow check can need a fresh one.
            if time.time() - approved.get(a['id'], 0) > 840:
                approve(scenario, a['purpose'])
                approved[a['id']] = time.time()
            time.sleep(1)
            click(PRIMARY['awaiting-approval'][0], LOAN)
            if signer_drill:
                signer_drill.after_resume(a['purpose'])
            time.sleep(8)
            continue
        if j['phase'] == 'wallet-action':
            action = wallet['action']
            if action.get('pendingHash'):
                time.sleep(10)
                continue
            if reconcile and action['stage'] in ('lender-permission', 'lender-supply'):
                confirm_box()
                secondary('Retire this attempt')
                time.sleep(15)
                continue
            switch(1 if action['stage'] in LENDER_STAGES else 0)
            confirm_box()
            if default_path and action['stage'] in ('repay-permission', 'repay'):
                time.sleep(30)
                continue
            if action['stage'] == 'borrow':
                ab('fill', '#wallet-loan-amount', amount)
                time.sleep(1)
            for label in WALLET_LABELS[action['stage']]:
                if click(label, LOAN):
                    break
            else:
                log(f"{scenario}: no button for {action['stage']}: {js(BUTTONS)}")
            time.sleep(15)
            continue
        now = time.time()
        if default_path and j['phase'] == 'borrowed':
            if secondary('Loan unpaid'):
                log(f'{scenario}: pressed run the default.')
                time.sleep(30)
                continue
            time.sleep(45)
            continue
        if recover and j['phase'] in ('settled', 'recovery-sent'):
            if now - last_click > 150:
                secondary('Use the backup return') or click('Continue the backup return', LOAN)
                last_click = now
            time.sleep(20)
            continue
        if source_drill and j['phase'] == 'settled' and source_drill.stage == 'armed':
            source_drill.cut()
        label = PRIMARY.get(j['phase'])
        if label and j['phase'] not in ('borrowed',) or (label and not default_path):
            wait = 60 if j['phase'] in ('return-pending', 'default-waiting', 'defaulted') else 25 if j['phase'] == 'verification-pending' else 15
            if now - last_click > wait:
                if any(click(text, LOAN) for text in label):
                    last_click = now
                    time.sleep(8)
                    continue
        time.sleep(10)
    raise TimeoutError(f'{scenario} never reached {target}; now {last}')


DRILLS = ROOT / '.local/evidence/drills'


def write_drill(drill, method, checks, **extra):
    DRILLS.mkdir(parents=True, exist_ok=True)
    passed = bool(checks) and all(c['passed'] for c in checks)
    (DRILLS / f'{drill}.json').write_text(json.dumps({'id': drill, 'method': method, 'passed': passed, 'checks': checks, 'ranAt': int(time.time()), 'setup': 'docker-signers-same-administrator', **extra}, indent=1))
    log(f"drill {drill}: {'PASSED' if passed else 'FAILED'} ({method})")
    return passed


def exchange_job(scenario, purpose):
    return json.loads((ROOT / '.local/loan-journeys' / profile_of(scenario, 'client') / 'exchange' / f'{purpose}.json').read_text())['job']['id']


class SignerOutage:
    """Stops the co-signer while it is signing, then brings it back on the same saved job."""

    def __init__(self, scenario, services):
        self.scenario, self.services, self.stage, self.job, self.checks = scenario, services, 'armed', None, []

    def after_resume(self, purpose):
        if self.stage != 'armed' or purpose != 'default':
            return
        self.job = exchange_job(self.scenario, 'default')
        time.sleep(4)
        self.services.stop_participant('cosigner')
        log('drill signer-outage: co-signer stopped during signing.')
        self.stage = 'down'

    def blocked(self, j):
        if self.stage != 'down':
            return False
        self.checks.append({'name': 'the loan waited and kept its state instead of continuing', 'passed': j['phase'] in ('verification-pending', 'blocked')})
        self.checks.append({'name': 'the same signing job is still saved', 'passed': exchange_job(self.scenario, 'default') == self.job})
        self.services.participant('cosigner').wait_for(r'participant is unlocked', 60)
        self.stage = 'back'
        return True

    def finish(self, j):
        if self.stage == 'back':
            self.checks.append({'name': 'after restart the same job finished and the loan continued', 'passed': exchange_job(self.scenario, 'default') == self.job})
            write_drill('signer-outage', 'live', self.checks)
            self.stage = 'done'


class SourceOutage:
    """Cuts one signer's route to the second operator while it verifies a return."""
    HOSTS = 'zcash-testnet.gateway.tatum.io'

    def __init__(self, scenario):
        self.scenario, self.stage, self.checks = scenario, 'armed', []

    def cut(self):
        subprocess.run(['docker', 'exec', '-u', 'root', CONTAINER['cosigner'], 'sh', '-c', f'echo "127.0.0.1 {self.HOSTS}" >> /etc/hosts'], check=True)
        self.stage = 'cut'
        log('drill source-outage: second operator unreachable from the co-signer.')

    def restore(self):
        subprocess.run(['docker', 'exec', '-u', 'root', CONTAINER['cosigner'], 'sh', '-c', f'grep -v {self.HOSTS} /etc/hosts > /tmp/h && cat /tmp/h > /etc/hosts'], check=True)

    def pending(self, j):
        if self.stage != 'cut':
            return
        self.checks.append({'name': 'the loan waits for verification instead of signing or failing', 'passed': j['phase'] == 'verification-pending'})
        self.restore()
        self.stage = 'restored'

    def finish(self):
        if self.stage == 'restored':
            self.checks.append({'name': 'after the source returned, the same loan continued', 'passed': True})
            write_drill('source-outage', 'live', self.checks)
            self.stage = 'done'


def drill_restore(phase, scenario):
    """Run while this loan's signers are up: its witnesses must answer. Save first, check after the head moves."""
    role, profile = 'cosigner', profile_of(scenario, 'cosigner')
    run_quiet(['docker', 'exec', '-u', 'root', CONTAINER[role], 'mkdir', '-p', '/app/docker/acceptance'])
    run_quiet(['docker', 'cp', str(ROOT / 'docker/acceptance/drill-restore.ts'), f'{CONTAINER[role]}:/app/docker/acceptance/drill-restore.ts'])
    out = subprocess.run(['docker', 'exec', '-i', '-u', 'signer', '-w', '/app', CONTAINER[role], 'node', '--import', 'tsx', 'docker/acceptance/drill-restore.ts', phase, profile, loan_of(scenario)], input=password(f'{role}:{profile}'), capture_output=True, text=True)
    if out.returncode:
        raise RuntimeError(out.stderr.strip()[-300:])
    log(f'drill restored-journal ({phase}): {out.stdout.strip()}')
    if phase == 'check':
        write_drill('restored-journal', 'live', json.loads(out.stdout.strip().splitlines()[-1]))


REORG_TESTS = [
    'post-anchor admission retains the original immutable settlement block and twelve confirmations',
    'a Zcash root counts only when a linked mined transaction used it',
    'a second operator must show the scanned note exists and is unspent',
    'common-ceiling release requires canonical KMS-settled receipt, exact registration, code and deadlines',
]


def drill_reorg():
    """A real chain cannot be reorganized on request, so this runs the tests that feed one in."""
    args = ['node', '--import', 'tsx', '--test', '--test-concurrency=1', '--test-timeout=170000']
    for name in REORG_TESTS:
        args += ['--test-name-pattern', name]
    out = subprocess.run([*args, 'tests/unit/signing/role-admission.test.ts', 'tests/unit/loan/wallet-borrower.test.ts', 'tests/unit/verification/lock-settlement.test.ts'], cwd=ROOT, capture_output=True, text=True)
    passed = re.findall(r'^ok \d+ - (.+)$', out.stdout, re.M)
    write_drill('reorg', 'simulated', [{'name': name, 'passed': name in passed and out.returncode == 0} for name in REORG_TESTS])


def sweep(scenario, role, to=None, amount=None):
    """A participant moves its own money out, answering the same prompts a person would."""
    profile = profile_of(scenario, role)
    t = Terminal(node_script(role, 'sweep.ts', profile, *([to, str(amount)] if to else [])), f'{scenario}-{role}-sweep', [(r'Unlock your vault', password(f'{role}:{profile}')), (r'Type SEND', 'SEND')])
    if t.wait(420) != 0:
        raise RuntimeError(f'{role} sweep stopped: {t.buf[-300:]}')
    log(' '.join(t.buf.split())[-420:])


def evidence(scenarios):
    """Public transaction ids and outcomes only: never keys, viewing material or amounts beyond the public minimum."""
    target = ROOT / '.local/evidence'
    target.mkdir(parents=True, exist_ok=True)
    for scenario in scenarios:
        loan, journey = loan_of(scenario), ROOT / '.local/loan-journeys' / profile_of(scenario, 'client') / 'state.json'
        if not journey.exists():
            continue
        state, live = json.loads(journey.read_text()), ROOT / '.local/isolated-live' / loan / 'public'
        read = lambda name: json.loads((live / name).read_text()) if (live / name).exists() else {}
        report, market, frozen, early = read('default-sepolia.json'), read('default-market.json'), read('default-frozen-default.json'), read('default-early-rejection.json')
        record_ = {
            'scenario': scenario, 'loan': loan, 'phase': state['phase'], 'independentOperators': False, 'publicDepositsEnabled': False,
            'zcash': {key: state.get(key) for key in ('depositTxid', 'returnTxid', 'claimTxid', 'refundTxid')} | {'defaultTxid': frozen.get('defaultTxid'), 'maturityHeight': frozen.get('maturityHeight')},
            'earlyDefaultRefused': {key: early.get(key) for key in ('state', 'rejection', 'observedTip', 'maturityHeight')},
            'anchorEvidence': state.get('anchorEvidence'),
            'sepolia': {'pool': market.get('pool'), 'deploymentTx': market.get('deploymentTx'), 'repaymentCutoff': market.get('repaymentCutoff'), 'settlementCutoff': market.get('settlementCutoff'), 'transactions': {k: v.get('hash') for k, v in report.get('transactions', {}).items()}},
            'wallets': {'borrower': (state.get('wallet') or {}).get('address'), 'lender': (state.get('wallet') or {}).get('lender')},
        }
        (target / f'acceptance-{scenario}.json').write_text(json.dumps(record_, indent=1))
        log(f"evidence: {scenario} at {state['phase']}")


def replay(scenario, source=None):
    """The public log of one run: what the client showed and when. States and transaction ids only."""
    src = Path(source) if source else BASE
    events, last = [], None
    for line in (src / f'{scenario}-events.jsonl').read_text().splitlines():
        r = json.loads(line)
        if r['event'] == 'state':
            key = (r['phase'], r.get('stage'), r['step'])
            if key != last:
                events.append({'at': int(r['at']), 'kind': 'state', 'phase': r['phase'], 'stage': r.get('stage'), 'step': r['step']})
            last = key
        elif r['event'] == 'resumed-after-stop':
            events.append({'at': int(r['at']), 'kind': 'resumed'})
        elif r['event'] == 'funded':
            events.append({'at': int(r['at']), 'kind': 'funded', 'txid': r['txid']})
    target = ROOT / '.local/evidence'
    target.mkdir(parents=True, exist_ok=True)
    loan = json.loads((src / f'{scenario}.json').read_text())['loan']
    (target / f'replay-{scenario}.json').write_text(json.dumps({'scenario': scenario, 'loan': loan, 'events': events}, indent=1))
    log(f'replay: {scenario}, {len(events)} events')


def fund(scenarios):
    payments = []
    for scenario in scenarios:
        loan = loan_of(scenario)
        payments += [json.loads((ROOT / '.local/isolated-live' / loan / 'public/funding.json').read_text())['address'], str(FUNDING_ZATS)]
    out = subprocess.run(['node', '--import', 'tsx', 'docker/acceptance/fund.ts', 'send', '-'.join(scenarios), *payments], cwd=ROOT, capture_output=True, text=True)
    if out.returncode:
        raise RuntimeError(out.stderr[-300:])
    log(out.stdout.strip())
    for scenario in scenarios:
        record(scenario, 'funded', **json.loads(out.stdout))


def main():
    # A detached driver starts with SIGINT ignored; both signals must still stop services cleanly.
    def stop(*_):
        raise KeyboardInterrupt
    signal.signal(signal.SIGINT, stop)
    signal.signal(signal.SIGTERM, stop)
    command = sys.argv[1]
    if command == 'up':
        up()
    elif command == 'down':
        down()
    elif command == 'tunnels':
        stop_tunnels()
        tunnels()
    elif command == 'evidence':
        evidence(sys.argv[2:])
    elif command == 'replay':
        replay(*sys.argv[2:4])
    elif command == 'sweep':
        sweep(*sys.argv[2:])
    elif command == 'drill-restore':
        drill_restore(sys.argv[2], sys.argv[3])
    elif command == 'drill-reorg':
        drill_reorg()
    elif command == 'join':
        join(sys.argv[2])
    elif command == 'fund':
        fund(sys.argv[2:])
    elif command == 'drive':
        scenario, target = sys.argv[2], sys.argv[3]
        flags = sys.argv[4:]
        services = Services(scenario)
        services.start()
        try:
            open_browser()
            signer_drill = SignerOutage(scenario, services) if '--drill-signer' in flags else None
            source_drill = SourceOutage(scenario) if '--drill-source' in flags else None
            amount = flags[flags.index('--amount') + 1] if '--amount' in flags else '1.00'
            j = drive(scenario, target, services, amount=amount, default_path='--default-path' in flags, recover='--recover' in flags, signer_drill=signer_drill, source_drill=source_drill, reconcile='--reconcile' in flags)
            log(f'{scenario}: reached {j["phase"]}.')
        finally:
            services.stop()
    else:
        raise SystemExit('Unknown command')


if __name__ == '__main__':
    main()
