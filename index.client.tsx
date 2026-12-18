import type { PluginClientContext } from "@getpaseo/plugin/client";
import { AccountsSurface } from "./client/accounts-surface";
import { contributeCommands } from "./client/commands";
import { contributeComposerItem } from "./client/composer-item";
import { contributePills } from "./client/pills";
import { PreferencesScreen } from "./client/settings-screen";
import { createZeroSubStore } from "./client/store";
import { SwitchRowView } from "./client/switch-row";
import { contributeWorkspaceButtons } from "./client/workspace-buttons";
import { SWITCH_ROW_KIND, SWITCH_ROW_VERSION, SwitchRowSchema } from "./shared/timeline";

export default function contribute(client: PluginClientContext) {
  const store = createZeroSubStore(client);
  store.start();

  client.addSurface("accounts", (props) => <AccountsSurface {...props} store={store} />);
  client.addSidebarItem({ id: "accounts", title: "Accounts (ZeroSub)", icon: "Users", surface: "accounts" });
  client.addSettingsScreen({
    id: "preferences",
    title: "ZeroSub preferences",
    icon: "SlidersHorizontal",
    Component: (props) => (
      <PreferencesScreen {...props} store={store} onOpenAccounts={() => client.openSurface("accounts")} />
    ),
  });
  client.addTimelineRenderer({
    kind: SWITCH_ROW_KIND,
    version: SWITCH_ROW_VERSION,
    schema: SwitchRowSchema,
    Component: SwitchRowView,
  });

  const stopCommands = contributeCommands(client, store);
  const control = contributeComposerItem(client, store);
  const stopPills = contributePills(client, store, control.added);
  const stopWorkspaceButtons = contributeWorkspaceButtons(client, store);

  return () => {
    stopWorkspaceButtons();
    stopPills();
    control.stop();
    stopCommands();
    store.stop();
  };
}
