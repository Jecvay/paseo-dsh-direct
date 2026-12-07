import {
  useRpc,
  useSubscription,
  type PluginHostProps,
} from "@getpaseo/plugin/client";
import { ScrollView } from "@getpaseo/plugin/client/ui";
import { useEffect, useRef, useState } from "react";
import { Pressable, Text, View } from "react-native";
import {
  isBackgroundJobActive,
  MAX_JOB_OUTPUT_PREVIEW_BYTES,
  stopAgentJob,
  watchAgentJobOutput,
  watchAgentJobs,
  type AgentJobOutputEvent,
  type AgentJobsRosterEvent,
  type BackgroundJobItem,
  type BackgroundJobStatus,
} from "../shared/background-jobs.js";
import {
  formatJobElapsed,
  formatJobStatusLabel,
} from "./background-jobs-model.js";

const OUTPUT_PREVIEW_CAP_KB = Math.round(MAX_JOB_OUTPUT_PREVIEW_BYTES / 1024);

export function monospaceFontForPlatform(platform: PluginHostProps["layout"]["platform"]): string {
  return platform === "ios" ? "Menlo" : "monospace";
}

export function statusBadgeColors(
  status: BackgroundJobStatus,
  theme: PluginHostProps["theme"],
): { backgroundColor: string; borderColor: string; color: string } {
  switch (status) {
    case "running":
      return {
        backgroundColor: theme.colors.accent,
        borderColor: theme.colors.accent,
        color: theme.colors.accentForeground,
      };
    case "stopping":
      return {
        backgroundColor: theme.colors.surface2,
        borderColor: theme.colors.border,
        color: theme.colors.statusWarning,
      };
    case "completed":
      return {
        backgroundColor: theme.colors.surface2,
        borderColor: theme.colors.border,
        color: theme.colors.statusSuccess,
      };
    case "killed":
      return {
        backgroundColor: theme.colors.surface2,
        borderColor: theme.colors.border,
        color: theme.colors.foregroundMuted,
      };
    case "failed":
      return {
        backgroundColor: theme.colors.surface2,
        borderColor: theme.colors.border,
        color: theme.colors.statusDanger,
      };
  }
}

export function ownerTag(job: BackgroundJobItem): string | undefined {
  if (job.ownerKind === "subagent") {
    return job.ownerLabel ? `Subagent · ${job.ownerLabel}` : "Subagent";
  }
  if (job.ownerKind === "shared") return "Shared";
  return undefined;
}

function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

/**
 * Shared live job roster subscription and 1-second elapsed ticker used by both
 * the composer popover and the resident `dsh-job` panel.
 */
export function useAgentJobsRoster(agentId: string) {
  const [entry, setEntry] = useState<{ agentId: string; event: AgentJobsRosterEvent } | null>(null);
  const [now, setNow] = useState(() => Date.now());

  const subscription = useSubscription(
    watchAgentJobs,
    { agentId },
    (event) => {
      setEntry({ agentId, event });
    },
  );

  const roster = entry?.agentId === agentId ? entry.event : null;
  const rosterClosed = subscription.status === "closed";
  const readyRoster =
    subscription.status !== "error" && roster?.state === "ready" ? roster : null;
  const jobs = readyRoster ? readyRoster.jobs : [];
  const runtimeId = readyRoster ? readyRoster.runtimeId : "";
  const hasActiveJobs =
    !rosterClosed && jobs.some((job) => isBackgroundJobActive(job.status));

  useEffect(() => {
    if (!hasActiveJobs) return;
    setNow(Date.now());
    const timer = setInterval(() => {
      setNow(Date.now());
    }, 1_000);
    return () => clearInterval(timer);
  }, [hasActiveJobs]);

  return {
    subscription,
    roster,
    rosterClosed,
    readyRoster,
    jobs,
    runtimeId,
    now,
  };
}

/**
 * Shared stop-action hook with synchronous double-tap guard and unmount safety.
 */
export function useJobStopper(agentId: string, runtimeId: string, rosterClosed: boolean) {
  const stopRpc = useRpc(stopAgentJob);
  const [stoppingKeys, setStoppingKeys] = useState<Record<string, boolean>>({});
  const [stopErrors, setStopErrors] = useState<Record<string, string>>({});
  const inFlightStopsRef = useRef<Set<string>>(new Set());
  const mountedRef = useRef(true);

  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
    };
  }, []);

  const jobKey = (jobId: string): string => `${runtimeId}:${jobId}`;

  const stopJob = (jobId: string): void => {
    if (!runtimeId || rosterClosed) return;
    const key = jobKey(jobId);
    if (inFlightStopsRef.current.has(key)) return;
    inFlightStopsRef.current.add(key);
    setStoppingKeys((previous) => ({ ...previous, [key]: true }));
    setStopErrors((previous) => {
      if (!(key in previous)) return previous;
      const next = { ...previous };
      delete next[key];
      return next;
    });
    void stopRpc({ agentId, runtimeId, jobId })
      .then((result) => {
        if (!mountedRef.current) return;
        if (result.outcome === "stale-session") {
          setStopErrors((previous) => ({
            ...previous,
            [key]: "Session reloaded before this stop request arrived.",
          }));
        } else if (result.outcome === "not-found") {
          setStopErrors((previous) => ({
            ...previous,
            [key]: "Job is no longer present in this DSH session.",
          }));
        }
      })
      .catch((error) => {
        if (!mountedRef.current) return;
        setStopErrors((previous) => ({
          ...previous,
          [key]: `Could not stop job: ${errorMessage(error)}`,
        }));
      })
      .finally(() => {
        inFlightStopsRef.current.delete(key);
        if (!mountedRef.current) return;
        setStoppingKeys((previous) => {
          if (!(key in previous)) return previous;
          const next = { ...previous };
          delete next[key];
          return next;
        });
      });
  };

  return {
    isStopping: (jobId: string) => stoppingKeys[jobKey(jobId)] === true,
    stopErrorFor: (jobId: string) => stopErrors[jobKey(jobId)],
    stopJob,
  };
}

export function JobStatusMeta({
  job,
  now,
  theme,
}: {
  job: BackgroundJobItem;
  now: number;
  theme: PluginHostProps["theme"];
}) {
  const active = isBackgroundJobActive(job.status);
  const elapsed =
    active || job.finishedAt !== undefined
      ? formatJobElapsed(job.startedAt, job.finishedAt ?? now)
      : "";
  const attribution = ownerTag(job);
  const badgeStyle = statusBadgeColors(job.status, theme);

  return (
    <View
      style={{
        flexDirection: "row",
        flexWrap: "wrap",
        alignItems: "center",
        gap: 6,
        marginTop: 6,
      }}
    >
      <View
        style={{
          borderWidth: 1,
          borderColor: badgeStyle.borderColor,
          borderRadius: 4,
          paddingHorizontal: 6,
          paddingVertical: 1,
          backgroundColor: badgeStyle.backgroundColor,
        }}
      >
        <Text
          style={{
            fontSize: 11,
            fontWeight: "600",
            color: badgeStyle.color,
          }}
        >
          {formatJobStatusLabel(job.status)}
        </Text>
      </View>
      {elapsed ? (
        <Text style={{ fontSize: 11, color: theme.colors.foregroundMuted }}>
          {elapsed}
        </Text>
      ) : null}
      {attribution ? (
        <Text style={{ fontSize: 11, color: theme.colors.foregroundMuted }}>
          {attribution}
        </Text>
      ) : null}
    </View>
  );
}

export function JobStopButton({
  job,
  stopping,
  rosterClosed,
  onStop,
  theme,
  paddingHorizontal = 8,
  paddingVertical = 4,
}: {
  job: BackgroundJobItem;
  stopping: boolean;
  rosterClosed: boolean;
  onStop: () => void;
  theme: PluginHostProps["theme"];
  paddingHorizontal?: number;
  paddingVertical?: number;
}) {
  if (!job.canStop) return null;
  const stopPending = stopping || job.status === "stopping";
  const stopDisabled = stopPending || rosterClosed;
  return (
    <Pressable
      accessibilityRole="button"
      accessibilityLabel={`Stop ${job.label}`}
      disabled={stopDisabled}
      onPress={onStop}
      style={{
        borderWidth: 1,
        borderColor: theme.colors.statusDanger,
        borderRadius: 6,
        paddingHorizontal,
        paddingVertical,
        backgroundColor: theme.colors.surface0,
        opacity: stopDisabled ? 0.55 : 1,
      }}
    >
      <Text
        style={{
          fontSize: 12,
          fontWeight: "600",
          color: theme.colors.statusDanger,
        }}
      >
        {stopPending ? "Stopping…" : "Stop"}
      </Text>
    </Pressable>
  );
}

export function JobRosterClosedBanner({
  visible,
  theme,
}: {
  visible: boolean;
  theme: PluginHostProps["theme"];
}) {
  if (!visible) return null;
  return (
    <Text
      style={{
        fontSize: 12,
        color: theme.colors.statusWarning,
        marginBottom: 8,
      }}
    >
      Job stream closed. Reopen to refresh.
    </Text>
  );
}

/**
 * Renders non-list roster states (error, loading, inactive, unsupported, empty).
 * Returns `null` once a supported ready roster has at least one job to display.
 */
export function JobRosterFallback({
  subscription,
  roster,
  rosterClosed,
  theme,
  errorPadding = 10,
}: {
  subscription: ReturnType<typeof useAgentJobsRoster>["subscription"];
  roster: AgentJobsRosterEvent | null;
  rosterClosed: boolean;
  theme: PluginHostProps["theme"];
  errorPadding?: number;
}) {
  const mutedTextStyle = { fontSize: 13, color: theme.colors.foregroundMuted } as const;

  if (subscription.status === "error") {
    return (
      <View
        style={{
          borderWidth: 1,
          borderColor: theme.colors.border,
          borderRadius: 8,
          backgroundColor: theme.colors.surface1,
          padding: errorPadding,
        }}
      >
        <Text
          style={{
            fontSize: 13,
            fontWeight: "600",
            color: theme.colors.statusDanger,
          }}
        >
          Could not load jobs
        </Text>
        <Text
          style={{
            fontSize: 12,
            color: theme.colors.foregroundMuted,
            marginTop: 4,
          }}
        >
          {subscription.error.message}
        </Text>
      </View>
    );
  }
  if (roster === null) {
    return (
      <Text style={mutedTextStyle}>
        {rosterClosed ? "Job stream is unavailable." : "Loading jobs…"}
      </Text>
    );
  }
  const message =
    roster.state === "inactive"
      ? "No active DSH session for this agent."
      : !roster.supported
        ? "Background job inspection is unavailable in this DSH profile."
        : roster.jobs.length === 0
          ? "No active jobs"
          : null;
  if (!message) return null;
  return (
    <>
      <JobRosterClosedBanner visible={rosterClosed} theme={theme} />
      <Text style={mutedTextStyle}>{message}</Text>
    </>
  );
}

export function JobOutputPreview({
  agentId,
  runtimeId,
  jobId,
  active,
  monospaceFont,
  theme,
  fillHeight = false,
}: {
  agentId: string;
  runtimeId: string;
  jobId: string;
  active: boolean;
  monospaceFont: string;
  theme: PluginHostProps["theme"];
  fillHeight?: boolean;
}) {
  const targetKey = `${agentId}:${runtimeId}:${jobId}`;
  const [entry, setEntry] = useState<{ key: string; event: AgentJobOutputEvent } | null>(null);

  const subscription = useSubscription(
    watchAgentJobOutput,
    { agentId, runtimeId, jobId },
    (event) => {
      setEntry({ key: targetKey, event });
    },
  );

  const snapshot = entry?.key === targetKey ? entry.event : null;
  const streamClosed = subscription.status === "closed";

  return (
    <View
      style={{
        marginTop: fillHeight ? 0 : 8,
        flex: fillHeight ? 1 : undefined,
        minHeight: fillHeight ? 0 : undefined,
        borderWidth: 1,
        borderColor: theme.colors.border,
        borderRadius: 6,
        backgroundColor: theme.colors.surface0,
        padding: fillHeight ? 10 : 8,
      }}
    >
      {subscription.status === "error" ? (
        <Text style={{ fontSize: 12, color: theme.colors.statusDanger }}>
          Could not read output: {subscription.error.message}
        </Text>
      ) : snapshot === null ? (
        <Text style={{ fontSize: 12, color: theme.colors.foregroundMuted }}>
          {streamClosed ? "Output is no longer available." : "Loading output…"}
        </Text>
      ) : snapshot.missing && !snapshot.text ? (
        <Text style={{ fontSize: 12, color: theme.colors.foregroundMuted }}>
          Output is no longer available.
        </Text>
      ) : !snapshot.text ? (
        <Text style={{ fontSize: 12, color: theme.colors.foregroundMuted }}>
          {active
            ? streamClosed
              ? "Output is no longer available."
              : "Waiting for output…"
            : "No output"}
        </Text>
      ) : (
        <>
          {snapshot.missing || streamClosed ? (
            <Text
              style={{
                fontSize: 11,
                color: theme.colors.statusWarning,
                marginBottom: 4,
              }}
            >
              Output stream ended; showing last captured output.
            </Text>
          ) : null}
          {snapshot.truncatedHead ? (
            <Text
              style={{
                fontSize: 11,
                color: theme.colors.foregroundMuted,
                marginBottom: 4,
              }}
            >
              {`Showing latest ${OUTPUT_PREVIEW_CAP_KB} KB`}
            </Text>
          ) : null}
          <ScrollView
            style={fillHeight ? { flex: 1, minHeight: 0 } : { maxHeight: 150 }}
            nestedScrollEnabled
          >
            <Text
              selectable
              style={{
                fontFamily: monospaceFont,
                fontSize: fillHeight ? 12 : 11,
                lineHeight: fillHeight ? 18 : 16,
                color: theme.colors.foreground,
              }}
            >
              {snapshot.text}
            </Text>
          </ScrollView>
        </>
      )}
    </View>
  );
}
