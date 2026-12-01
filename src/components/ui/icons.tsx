"use client";

import {
  ArrowDownIcon, ArrowRightIcon, ArrowUpRightIcon, ArrowSquareOutIcon, BankIcon,
  CaretDownIcon, CheckIcon, ClockCountdownIcon, CopyIcon,
  FlaskIcon, GlobeIcon, InfoIcon, LockKeyIcon, ShieldCheckIcon,
  SignOutIcon, SpinnerGapIcon, WalletIcon, XIcon, ListIcon,
  CheckCircleIcon, WarningCircleIcon, HourglassMediumIcon, ArrowsClockwiseIcon, TerminalWindowIcon,
  KeyIcon, CaretRightIcon, UsersThreeIcon, PlayIcon, PauseIcon, SkipBackIcon, SkipForwardIcon,
  CaretLeftIcon, QuestionIcon,
  type Icon, type IconProps,
} from "@phosphor-icons/react";

/** Rounded, filled UI icons. Never mix outline/filled families across a view. */
function filled(Component: Icon) {
  return function FilledIcon(props: IconProps) {
    return <Component weight="fill" aria-hidden="true" focusable="false" {...props} />;
  };
}

export const ExternalLink = filled(ArrowSquareOutIcon);
export const ArrowDown = filled(ArrowDownIcon);
export const ArrowRight = filled(ArrowRightIcon);
export const ArrowUpRight = filled(ArrowUpRightIcon);
export const Landmark = filled(BankIcon);
export const ChevronDown = filled(CaretDownIcon);
export const Check = filled(CheckIcon);
export const Clock3 = filled(ClockCountdownIcon);
export const Copy = filled(CopyIcon);
export const FlaskConical = filled(FlaskIcon);
export const Globe2 = filled(GlobeIcon);
export const Info = filled(InfoIcon);
export const LockKeyhole = filled(LockKeyIcon);
export const ShieldCheck = filled(ShieldCheckIcon);
export const LogOut = filled(SignOutIcon);
export const LoaderCircle = filled(SpinnerGapIcon);
export const Wallet = filled(WalletIcon);
export const X = filled(XIcon);
export const Menu = filled(ListIcon);
export const CheckCircle = filled(CheckCircleIcon);
export const WarningCircle = filled(WarningCircleIcon);
export const Hourglass = filled(HourglassMediumIcon);
export const Refresh = filled(ArrowsClockwiseIcon);
export const Terminal = filled(TerminalWindowIcon);
export const Key = filled(KeyIcon);
export const ChevronRight = filled(CaretRightIcon);
export const Users = filled(UsersThreeIcon);
export const Play = filled(PlayIcon);
export const Pause = filled(PauseIcon);
export const SkipBack = filled(SkipBackIcon);
export const SkipForward = filled(SkipForwardIcon);
export const ChevronLeft = filled(CaretLeftIcon);
export const Question = filled(QuestionIcon);
// A plain tick for small status circles, where the filled glyph reads as a checkbox.
export function Tick(props: IconProps) { return <CheckIcon weight="bold" aria-hidden="true" focusable="false" {...props} />; }
