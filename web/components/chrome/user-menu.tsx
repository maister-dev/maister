import type { GlobalRole } from "@/lib/db/schema";
import type { ReactElement } from "react";

import { getTranslations } from "next-intl/server";

import { UserMenuPopover } from "@/components/chrome/user-menu-popover";
import { signOutUser } from "@/app/(app)/account/actions";

export interface NavUser {
  canChangePassword?: boolean;
  email: string;
  initials: string;
  name: string;
  role: GlobalRole;
}

export interface UserMenuProps {
  user: NavUser;
}

export async function UserMenu({ user }: UserMenuProps): Promise<ReactElement> {
  const t = await getTranslations("accountMenu");

  return (
    <UserMenuPopover
      label={t("label")}
      passwordLabel={t("password")}
      roleLabel={t(`role.${user.role}`)}
      settingsLabel={t("settings")}
      signOutAction={signOutUser}
      signOutLabel={t("signOut")}
      user={user}
    />
  );
}
