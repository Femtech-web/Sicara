#!/bin/sh
# Starts the driver in its own session so an editor restart cannot kill a funded run.
log="$1"; shift
# caffeinate: a sleeping Mac stops Docker and the tunnels mid-loan.
exec caffeinate -ims python3 -c 'import os,sys;os.setsid();f=os.open(sys.argv[1],os.O_WRONLY|os.O_CREAT|os.O_APPEND,0o600);os.dup2(f,1);os.dup2(f,2);n=os.open("/dev/null",os.O_RDONLY);os.dup2(n,0);os.execvp("python3",["python3","docker/acceptance/run.py"]+sys.argv[2:])' "$log" "$@" &
