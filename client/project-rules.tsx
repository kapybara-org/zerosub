import { usePaseo, type PluginSurfaceProps } from "@getpaseo/plugin/client";
import { useToast } from "@getpaseo/plugin/client/react-native";
import { SettingsAction, SettingsCard, SettingsInput, SettingsRow, SettingsSelect } from "@getpaseo/plugin/client/ui";
import { useEffect, useState } from "react";
import { Text, View } from "react-native";
import type { input as ZodInput } from "zod";
import { FAMILIES, FAMILY_LABEL, type AccountRule, type Family, type StateView } from "../shared/model";
import { setAccountRules } from "../shared/rpc";
import { folderRuleFor } from "../shared/rules";
import { pinLabel, pinnableFamilies, ruleLabel, UNPINNED, usualStart } from "./rules";
import { describe, type ZeroSubStore } from "./store";
import { IconButton, useText } from "./ui";

type Theme = PluginSurfaceProps["theme"];
type RuleInput = ZodInput<typeof setAccountRules.input>;
/** Saves a change to a rule; resolves to whether it was saved, having said why not. */
type Save = (input: RuleInput) => Promise<boolean>;

/** A Paseo project, as the list shows it: by name, with its root folder. */
export interface ListedProject {
  id: string;
  name: string;
  root: string;
}

type Projects = { status: "loading" } | { status: "ready"; projects: ListedProject[] } | { status: "error"; message: string };

/** Paseo's projects by name, as `paseo.projects.list()` gives them. */
export function listedProjects(projects: readonly { projectId: string; projectDisplayName: string; projectRootPath: string }[]): ListedProject[] {
  return projects
    .map((project) => ({ id: project.projectId, name: project.projectDisplayName, root: project.projectRootPath }))
    .sort((a, b) => a.name.localeCompare(b.name) || a.root.localeCompare(b.root));
}

/** The choices for one provider: no pin first (saying what that means here), then its accounts. */
export function pinChoices(state: StateView, family: Family, unpinned: string): Array<{ label: string; value: string }> {
  return [
    { label: unpinned, value: UNPINNED },
    ...state.accounts.filter((account) => account.family === family).map((account) => ({ label: pinLabel(account), value: account.id })),
  ];
}

/** What leaving a project unpinned means for `family`: a folder's account holding its root, or the usual start. */
export function projectUnpinned(state: StateView, family: Family, root: string): string {
  const folder = folderRuleFor(state.rules, family, root);
  if (!folder) return `Not pinned: ${usualStart(state, family)}`;
  const account = state.accounts.find((entry) => entry.id === folder.accountId)?.label ?? "a removed account";
  return `As ${state.rules?.folders[folder.key]?.label ?? folder.key}: ${account}`;
}

/** A rule's accounts in a line: "Claude: work · ChatGPT: gpt-work". */
export function ruleSummary(state: StateView, rule: AccountRule): string {
  return FAMILIES.filter((family) => rule.accounts[family])
    .map((family) => `${FAMILY_LABEL[family]}: ${state.accounts.find((account) => account.id === rule.accounts[family])?.label ?? "a removed account"}`)
    .join(" · ");
}

/** The change that clears every provider a rule pins. */
function cleared(rule: AccountRule): Record<string, null> {
  return Object.fromEntries(FAMILIES.filter((family) => rule.accounts[family]).map((family) => [family, null]));
}

/**
 * Accounts pinned to Paseo's projects, workspaces and folders, on the Accounts screen: each project
 * Paseo lists, with its root folder, and an account per provider; the workspaces pinned from their
 * header, under their project, to clear; and the folders pinned, with one to add. Shown once a
 * provider has two accounts or more, with a server that keeps rules.
 */
export function ProjectRules({ theme, state, store }: { theme: Theme; state: StateView; store: ZeroSubStore }) {
  const text = useText(theme);
  const paseo = usePaseo();
  const toast = useToast();
  const [projects, setProjects] = useState<Projects>({ status: "loading" });
  // Asking again lists the projects again.
  const [asked, setAsked] = useState(0);
  useEffect(() => {
    let live = true;
    paseo.projects
      .list()
      .then((result) => {
        if (live) setProjects({ status: "ready", projects: listedProjects(result.projects ?? []) });
      })
      .catch((error: unknown) => {
        if (live) setProjects({ status: "error", message: describe(error) });
      });
    return () => {
      live = false;
    };
  }, [paseo, asked]);
  const families = pinnableFamilies(state);
  const rules = state.rules;
  if (!rules || families.length === 0) return null;

  const save: Save = (input) =>
    store.rpc(setAccountRules, input).then(
      () => true,
      (error: unknown) => {
        toast.error(describe(error));
        return false;
      },
    );
  const listed = projects.status === "ready" ? projects.projects : [];
  const known = new Set(listed.map((project) => project.id));
  const workspaceRules = Object.entries(rules.workspaces);
  // Rules of projects Paseo doesn't list now, and workspaces with none of these, so they can be cleared.
  const gone = projects.status === "ready" ? Object.entries(rules.projects).filter(([id]) => !known.has(id)) : [];
  const strays = projects.status === "ready" ? workspaceRules.filter(([, rule]) => !rule.projectId || !known.has(rule.projectId)) : [];
  return (
    <View style={{ gap: 10 }}>
      <View style={{ flexDirection: "row", alignItems: "center", justifyContent: "space-between", gap: 8 }}>
        <Text style={text.heading} accessibilityRole="header">
          Projects and workspaces
        </Text>
        <IconButton
          theme={theme}
          icon="RefreshCw"
          label="Refresh projects"
          tooltip="List Paseo's projects again"
          onPress={() => {
            setProjects({ status: "loading" });
            setAsked(asked + 1);
          }}
        />
      </View>
      <Text style={text.small}>
        New agents in a project start on the account pinned to it, ahead of the default and spreading; an account picked for the
        agent itself still comes first. To pin one to a single workspace, use the accounts button in its header. Agents already
        running stay where they are.
      </Text>
      {projects.status === "loading" ? <Text style={text.muted}>Loading projects…</Text> : null}
      {projects.status === "error" ? <Text style={text.danger}>Couldn't list Paseo's projects: {projects.message}</Text> : null}
      {projects.status === "ready" && listed.length === 0 ? <Text style={text.muted}>No projects in Paseo yet.</Text> : null}
      {listed.map((project) => (
        <SettingsCard key={project.id}>
          <SettingsRow label={project.name} hint={project.root} />
          {families.map((family) => (
            <SettingsSelect
              key={family}
              label={`${FAMILY_LABEL[family]} account`}
              value={rules.projects[project.id]?.accounts[family] ?? UNPINNED}
              options={pinChoices(state, family, projectUnpinned(state, family, project.root))}
              onValueChange={(value) =>
                void save({ scope: "project", key: project.id, accounts: { [family]: value === UNPINNED ? null : value }, label: ruleLabel(project.name) })
              }
            />
          ))}
          {workspaceRules
            .filter(([, rule]) => rule.projectId === project.id)
            .map(([id, rule]) => (
              <SettingsAction
                key={id}
                label={`Workspace ${rule.label ?? id}: ${ruleSummary(state, rule)}`}
                actionLabel="Clear"
                onPress={() => void save({ scope: "workspace", key: id, accounts: cleared(rule) })}
              />
            ))}
        </SettingsCard>
      ))}
      {gone.length > 0 || strays.length > 0 ? (
        <SettingsCard>
          {gone.map(([id, rule]) => (
            <SettingsAction
              key={id}
              label={`${rule.label ?? id}, no longer in Paseo: ${ruleSummary(state, rule)}`}
              actionLabel="Remove"
              onPress={() => void save({ scope: "project", key: id, accounts: cleared(rule) })}
            />
          ))}
          {strays.map(([id, rule]) => (
            <SettingsAction
              key={id}
              label={`Workspace ${rule.label ?? id}: ${ruleSummary(state, rule)}`}
              actionLabel="Clear"
              onPress={() => void save({ scope: "workspace", key: id, accounts: cleared(rule) })}
            />
          ))}
        </SettingsCard>
      ) : null}
      <Text style={text.strong} accessibilityRole="header">
        Folders
      </Text>
      <Text style={text.small}>
        A project with no account of its own for a provider uses the one pinned to the deepest folder holding its root folder,
        so projects you add later are covered too. Paseo's worktrees count as their project's.
      </Text>
      {Object.entries(rules.folders).map(([folder, rule]) => (
        <SettingsCard key={folder}>
          <SettingsRow label={rule.label ?? folder} />
          {families.map((family) => (
            <SettingsSelect
              key={family}
              label={`${FAMILY_LABEL[family]} account`}
              value={rule.accounts[family] ?? UNPINNED}
              options={pinChoices(state, family, "Not pinned")}
              onValueChange={(value) => void save({ scope: "folder", key: folder, accounts: { [family]: value === UNPINNED ? null : value } })}
            />
          ))}
          <SettingsAction
            label="Stop pinning accounts to this folder"
            actionLabel="Remove"
            onPress={() => void save({ scope: "folder", key: folder, accounts: cleared(rule) })}
          />
        </SettingsCard>
      ))}
      <AddFolder state={state} families={families} save={save} />
    </View>
  );
}

/** A folder to pin accounts to: its path, and an account for one provider or more. */
function AddFolder({ state, families, save }: { state: StateView; families: Family[]; save: Save }) {
  const [folder, setFolder] = useState("");
  const [picked, setPicked] = useState<Partial<Record<Family, string>>>({});
  // Each folder added clears the form: its input is made again.
  const [round, setRound] = useState(0);
  const [busy, setBusy] = useState(false);
  const chosen = families.filter((family) => picked[family] && picked[family] !== UNPINNED);
  const path = folder.trim();
  return (
    <SettingsCard>
      <SettingsInput
        key={`folder-${round}`}
        label="Pin accounts to a folder"
        hint="Its full path on this host, like ~/work, written as the projects' folders are above: it's matched by that text, case and links included."
        placeholder="~/work"
        initialValue=""
        onChangeText={setFolder}
        disabled={busy}
      />
      {families.map((family) => (
        <SettingsSelect
          key={`${family}-${round}`}
          label={`${FAMILY_LABEL[family]} account`}
          value={picked[family] ?? UNPINNED}
          options={pinChoices(state, family, "Not pinned")}
          onValueChange={(value) => setPicked({ ...picked, [family]: value })}
          disabled={busy}
        />
      ))}
      <SettingsAction
        label="Projects in it without an account of their own start new agents on these"
        actionLabel="Pin"
        disabled={busy || !path || chosen.length === 0}
        onPress={() => {
          setBusy(true);
          void save({ scope: "folder", key: path, accounts: Object.fromEntries(chosen.map((family) => [family, picked[family]!])) }).then((saved) => {
            setBusy(false);
            if (!saved) return;
            setFolder("");
            setPicked({});
            setRound(round + 1);
          });
        }}
      />
    </SettingsCard>
  );
}
