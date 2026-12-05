import type {ComponentType} from "react";

import {
  ArrowRightArrowLeft,
  ArrowRightFromSquare,
  CircleQuestion,
  Gear,
  LayoutHeaderCellsLarge,
  ShieldCheck,
  Terminal,
} from "@gravity-ui/icons";

export type NavItem = {
  readonly href: string;
  readonly label: string;
  readonly icon: ComponentType<{className?: string}>;
  readonly badge?: string;
  readonly external?: boolean;
};

export const GITHUB_REPO_URL = "https://github.com/maceip/Outrider";

export const NAV_ITEMS: readonly NavItem[] = [
  {href: "/", icon: ShieldCheck, label: "Live IPS"},
  {href: "/traffic", icon: ArrowRightArrowLeft, label: "Traffic"},
  {href: "/inspector", icon: Terminal, label: "Inspector"},
  {href: "/omni", icon: LayoutHeaderCellsLarge, label: "Omni-Pane"},
  {href: "/settings", icon: Gear, label: "Settings"},
] as const;

export const FOOTER_ITEMS: readonly NavItem[] = [
  {href: "/help", icon: CircleQuestion, label: "Help"},
  {external: true, href: GITHUB_REPO_URL, icon: ArrowRightFromSquare, label: "GitHub"},
] as const;
