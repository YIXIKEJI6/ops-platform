"use client";

import { type ComponentType, useState } from "react";

import { Avatar } from "@/components/base/avatar/avatar";
import {
  Dropdown,
  DropdownDivider,
  DropdownGroup,
  DropdownItem,
  DropdownPopover,
  DropdownTrigger,
} from "@/components/base/dropdown/dropdown";

export type UserMenuUser = {
  name: string;
  description?: string;
  avatarSrc?: string;
  initials?: string;
};

export type UserMenuAction = {
  id: string;
  label: string;
  icon?: ComponentType<{ className?: string; "aria-hidden"?: boolean | "true" | "false" }>;
  onSelect: () => void;
};

export function UserMenu({ user, actions = [] }: { user: UserMenuUser; actions?: readonly UserMenuAction[] }) {
  const [open, setOpen] = useState(false);
  return (
    <Dropdown isOpen={open} onOpenChange={setOpen}>
      <DropdownTrigger
        aria-label={`用户菜单，${user.name}`}
        className="flex size-9 shrink-0 items-center justify-center rounded-full hover:bg-background-secondary-hover"
      >
        <Avatar
          src={user.avatarSrc}
          initials={user.initials ?? user.name.slice(0, 1)}
          size="md"
          color="neutral"
          alt=""
        />
      </DropdownTrigger>
      <DropdownPopover aria-label="用户菜单" placement="bottom end" offset={8}>
        <div className="flex min-w-0 flex-col gap-1 px-2 py-2">
          <p className="truncate text-body-medium text-text-primary" dir="auto">
            {user.name}
          </p>
          {user.description && (
            <p className="truncate text-caption-1-regular text-text-tertiary" dir="auto">
              {user.description}
            </p>
          )}
        </div>
        {actions.length > 0 && (
          <>
            <DropdownDivider />
            <DropdownGroup>
              {actions.map(({ id, label, icon: Icon, onSelect }) => (
                <DropdownItem
                  key={id}
                  onSelect={() => {
                    setOpen(false);
                    onSelect();
                  }}
                >
                  {Icon && <Icon className="size-4 shrink-0 text-foreground-icon-secondary" aria-hidden />}
                  <span className="flex-1 text-start">{label}</span>
                </DropdownItem>
              ))}
            </DropdownGroup>
          </>
        )}
      </DropdownPopover>
    </Dropdown>
  );
}
