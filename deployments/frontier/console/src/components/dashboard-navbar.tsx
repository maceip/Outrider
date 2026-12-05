"use client";

import type {Selection} from "@heroui/react";

import {Bars, Moon, Sun} from "@gravity-ui/icons";
import {Button, Chip, Dropdown, Label} from "@heroui/react";
import {Navbar} from "@heroui-pro/react";

import {useCoreStore} from "../lib/core-store";
import {withWwwBasePath} from "../lib/www-base-path";
import {NAV_ITEMS} from "../nav-items";

import {setSilvectorTheme, useThemeMode} from "./theme-toggle";

export interface DashboardNavbarProps {
  normalizedPathname?: string;
  onNavigate?: (href: string) => void;
}

const CONSOLE_VIEWS = [
  {href: "/", label: "Live IPS"},
  {href: "/traffic", label: "Traffic"},
  {href: "/inspector", label: "Inspector"},
  {href: "/omni", label: "Omni-Pane"},
] as const;

export function DashboardNavbar({
  normalizedPathname = "/",
  onNavigate,
}: DashboardNavbarProps) {
  const {connected, exportHar, snapshot, traffics} = useCoreStore();
  const theme = useThemeMode();
  const isDark = theme === "brutalism-dark";

  const ipsEventCount = snapshot?.ips?.stats.total_events ?? 0;

  const handleNavigate = (href: string) => {
    onNavigate?.(href);
  };

  const handleMobileRouteSelect = (keys: Selection) => {
    if (keys === "all") return;
    const selected = keys.values().next().value;

    if (typeof selected === "string") {
      handleNavigate(selected);
    }
  };

  const isOnDesk = normalizedPathname === "/";

  return (
    <Navbar
      className="border-separator bg-background border-b"
      height="2.25rem"
      maxWidth="full"
      size="sm"
    >
      <Navbar.Header className="h-9 justify-between gap-2 px-3">
        <Navbar.Brand className="min-w-0 gap-2">
          {/* eslint-disable-next-line @next/next/no-img-element -- static export served under basePath */}
          <img
            alt="Silvector"
            className="size-5 shrink-0 rounded-sm object-contain"
            height={20}
            src={withWwwBasePath(`/brand/${isDark ? "dark" : "light"}/conduit-icon-64.png`)}
            width={20}
          />
          <span className="text-foreground truncate text-xs font-semibold tracking-[-0.02em]">
            Silvector
          </span>
          <Chip
            className="font-mono tabular-nums"
            color={connected ? "success" : "default"}
            size="sm"
            variant="soft"
          >
            {connected ? "IPS · Live" : "IPS · Offline"}
          </Chip>
        </Navbar.Brand>

        <Navbar.Content className="shrink-0 gap-1">
          {isOnDesk ? (
            <span className="text-muted hidden pr-2 font-mono text-[11px] tabular-nums xl:inline">
              {`${ipsEventCount} events · ${traffics.length} frames`}
            </span>
          ) : null}

          {CONSOLE_VIEWS.map((view) => (
            <Button
              key={view.href}
              className={view.href === "/" && !isOnDesk ? "inline-flex" : "hidden md:inline-flex"}
              size="sm"
              variant={normalizedPathname === view.href ? "secondary" : "ghost"}
              onPress={() => handleNavigate(view.href)}
            >
              {view.label}
            </Button>
          ))}

          <Dropdown>
            <Button
              isIconOnly
              aria-label="Open view switcher"
              className="inline-flex md:hidden"
              size="sm"
              variant="ghost"
            >
              <Bars className="size-3.5" />
            </Button>
            <Dropdown.Popover placement="bottom end">
              <Dropdown.Menu
                aria-label="Console views"
                selectedKeys={new Set([normalizedPathname])}
                selectionMode="single"
                onSelectionChange={handleMobileRouteSelect}
              >
                {[...NAV_ITEMS, {href: "/help", label: "Help"}].map((item) => (
                  <Dropdown.Item key={item.href} id={item.href} textValue={item.label}>
                    <Label className="text-xs">{item.label}</Label>
                    <Dropdown.ItemIndicator />
                  </Dropdown.Item>
                ))}
              </Dropdown.Menu>
            </Dropdown.Popover>
          </Dropdown>

          <Button className="hidden lg:inline-flex" size="sm" variant="tertiary" onPress={exportHar}>
            Export HAR
          </Button>
          <Button
            className="hidden md:inline-flex"
            size="sm"
            variant={normalizedPathname === "/settings" ? "secondary" : "ghost"}
            onPress={() => handleNavigate("/settings")}
          >
            Settings
          </Button>
          <Button
            className="hidden lg:inline-flex"
            size="sm"
            variant={normalizedPathname === "/help" ? "secondary" : "ghost"}
            onPress={() => handleNavigate("/help")}
          >
            Help
          </Button>
          <Button
            isIconOnly
            aria-label={isDark ? "Switch to light theme" : "Switch to dark theme"}
            size="sm"
            variant="ghost"
            onPress={() => setSilvectorTheme(isDark ? "brutalism-light" : "brutalism-dark")}
          >
            {isDark ? <Sun className="size-3.5" /> : <Moon className="size-3.5" />}
          </Button>
        </Navbar.Content>
      </Navbar.Header>
    </Navbar>
  );
}
