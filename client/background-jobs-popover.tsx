import {
  useRpc,
  useSubscription,
  type PluginButtonContentProps,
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
  formatJobsHeaderSummary,
  formatJobStatusLabel,
} from "./background-jobs-model.js";

const OUTPUT_PREVIEW_CAP_KB = Math.round(MAX_JOB_OUTPUT_PREVIEW_BYTES / 1024);

interface JobsPopoverLifecycle {
  onOpen(agentId: string): void;
  onClose(agentId: string): void;
}

function statusBadgeColors(
  status: BackgroundJobStatus,
  theme: PluginButtonContentProps["theme"],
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

function ownerTag(job: BackgroundJobItem): string | undefined {
  if (job.ownerKind === "subagent") {
    return job.ownerLabel ? `Subagent · ${job.ownerLabel}` : "Subagent";
  }
  if (job.ownerKind === "shared") return "Shared";
  return undefined;
}

function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

function JobOutputPreview({
  agentId,
  runtimeId,
  jobId,
  active,
  monospaceFont,
  theme,
}: {
  agentId: string;
  runtimeId: string;
  jobId: string;
  active: boolean;
  monospaceFont: string;
  theme: PluginButtonContentProps["theme"];
}) {
  const [snapshot, setSnapshot] = useState<AgentJobOutputEvent | null>(null);

  const subscription = useSubscription(
    watchAgentJobOutput,
    { agentId, runtimeId, jobId },
    (event) => {
      setSnapshot(event);
    },
  );

  return (
    <View
      style={{
        marginTop: 8,
        borderWidth: 1,
        borderColor: theme.colors.border,
        borderRadius: 6,
        backgroundColor: theme.colors.surface0,
        padding: 8,
      }}
    >
      {subscription.status === "error" ? (
        <Text style={{ fontSize: 12, color: theme.colors.statusDanger }}>
          Could not read output: {subscription.error.message}
        </Text>
      ) : snapshot === null ? (
        <Text style={{ fontSize: 12, color: theme.colors.foregroundMuted }}>
          {subscription.status === "closed"
            ? "Output is no longer available."
            : "Loading output…"}
        </Text>
      ) : snapshot.missing && !snapshot.text ? (
        <Text style={{ fontSize: 12, color: theme.colors.foregroundMuted }}>
          Output is no longer available.
        </Text>
      ) : !snapshot.text ? (
        <Text style={{ fontSize: 12, color: theme.colors.foregroundMuted }}>
          {active ? "Waiting for output…" : "No output"}
        </Text>
      ) : (
        <>
          {snapshot.missing || subscription.status === "closed" ? (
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
          <ScrollView style={{ maxHeight: 150 }} nestedScrollEnabled>
            <Text
              selectable
              style={{
                fontFamily: monospaceFont,
                fontSize: 11,
                lineHeight: 16,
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

function JobRow({
  agentId,
  runtimeId,
  job,
  now,
  expanded,
  stopping,
  rosterClosed,
  stopError,
  monospaceFont,
  theme,
  onToggleOutput,
  onStop,
}: {
  agentId: string;
  runtimeId: string;
  job: BackgroundJobItem;
  now: number;
  expanded: boolean;
  stopping: boolean;
  rosterClosed: boolean;
  stopError?: string;
  monospaceFont: string;
  theme: PluginButtonContentProps["theme"];
  onToggleOutput: () => void;
  onStop: () => void;
}) {
  const active = isBackgroundJobActive(job.status);
  const elapsed =
    active || job.finishedAt !== undefined
      ? formatJobElapsed(job.startedAt, job.finishedAt ?? now)
      : "";
  const attribution = ownerTag(job);
  const note = active ? job.progress : job.detail;
  const stopDisabled = stopping || job.status === "stopping" || rosterClosed;
  const badgeStyle = statusBadgeColors(job.status, theme);

  return (
    <View
      style={{
        borderWidth: 1,
        borderColor: theme.colors.border,
        borderRadius: 8,
        backgroundColor: theme.colors.surface1,
        padding: 10,
        marginBottom: 8,
      }}
    >
      <View
        style={{
          flexDirection: "row",
          alignItems: "flex-start",
          justifyContent: "space-between",
          gap: 8,
        }}
      >
        <View style={{ flex: 1, minWidth: 0 }}>
          <Text
            numberOfLines={expanded ? 4 : 2}
            style={{
              fontFamily: monospaceFont,
              fontSize: 12,
              lineHeight: 17,
              fontWeight: "500",
              color: theme.colors.foreground,
            }}
          >
            {job.label}
          </Text>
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
          {note ? (
            <Text
              numberOfLines={2}
              style={{
                fontSize: 11,
                lineHeight: 15,
                color: theme.colors.foregroundMuted,
                marginTop: 4,
              }}
            >
              {note}
            </Text>
          ) : null}
        </View>

        <View style={{ flexDirection: "row", alignItems: "center", gap: 6 }}>
          {job.canReadOutput ? (
            <Pressable
              accessibilityRole="button"
              accessibilityLabel={
                expanded ? `Hide output for ${job.label}` : `Show output for ${job.label}`
              }
              onPress={onToggleOutput}
              style={{
                borderWidth: 1,
                borderColor: theme.colors.border,
                borderRadius: 6,
                paddingHorizontal: 8,
                paddingVertical: 4,
                backgroundColor: theme.colors.surface2,
              }}
            >
              <Text
                style={{
                  fontSize: 12,
                  fontWeight: "500",
                  color: theme.colors.foreground,
                }}
              >
                {expanded ? "Hide" : "Output"}
              </Text>
            </Pressable>
          ) : null}
          {job.canStop ? (
            <Pressable
              accessibilityRole="button"
              accessibilityLabel={`Stop ${job.label}`}
              disabled={stopDisabled}
              onPress={onStop}
              style={{
                borderWidth: 1,
                borderColor: theme.colors.statusDanger,
                borderRadius: 6,
                paddingHorizontal: 8,
                paddingVertical: 4,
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
                {stopDisabled ? "Stopping…" : "Stop"}
              </Text>
            </Pressable>
          ) : null}
        </View>
      </View>

      {stopError ? (
        <Text
          style={{
            fontSize: 11,
            color: theme.colors.statusDanger,
            marginTop: 6,
          }}
        >
          {stopError}
        </Text>
      ) : null}

      {expanded && job.canReadOutput ? (
        <JobOutputPreview
          agentId={agentId}
          runtimeId={runtimeId}
          jobId={job.id}
          active={active}
          monospaceFont={monospaceFont}
          theme={theme}
        />
      ) : null}
    </View>
  );
}

function AgentBackgroundJobsPopover({
  agentId,
  theme,
  layout,
  lifecycle,
}: {
  agentId: string;
  theme: PluginButtonContentProps["theme"];
  layout: PluginButtonContentProps["layout"];
  lifecycle: JobsPopoverLifecycle;
}) {
  const stopRpc = useRpc(stopAgentJob);
  const [roster, setRoster] = useState<AgentJobsRosterEvent | null>(null);
  const [toggledOutput, setToggledOutput] = useState<Record<string, boolean>>({});
  const [stoppingKeys, setStoppingKeys] = useState<Record<string, boolean>>({});
  const [stopErrors, setStopErrors] = useState<Record<string, string>>({});
  const [now, setNow] = useState(() => Date.now());
  const inFlightStopsRef = useRef(new Set<string>());
  const mountedRef = useRef(true);

  useEffect(() => {
    mountedRef.current = true;
    lifecycle.onOpen(agentId);
    return () => {
      mountedRef.current = false;
      lifecycle.onClose(agentId);
    };
  }, [agentId, lifecycle]);

  const subscription = useSubscription(
    watchAgentJobs,
    { agentId },
    (event) => {
      setRoster(event);
    },
  );

  const rosterClosed = subscription.status === "closed";
  const readyRoster =
    subscription.status !== "error" && roster?.state === "ready" ? roster : null;
  const jobs = readyRoster ? readyRoster.jobs : [];
  const runtimeId = readyRoster ? readyRoster.runtimeId : "";
  const activeJobs: BackgroundJobItem[] = [];
  const recentJobs: BackgroundJobItem[] = [];
  for (const job of jobs) {
    if (isBackgroundJobActive(job.status)) activeJobs.push(job);
    else recentJobs.push(job);
  }
  const hasActiveJobs = activeJobs.length > 0 && !rosterClosed;

  useEffect(() => {
    if (!hasActiveJobs) return;
    setNow(Date.now());
    const timer = setInterval(() => {
      setNow(Date.now());
    }, 1_000);
    return () => clearInterval(timer);
  }, [hasActiveJobs]);

  const monospaceFont = layout.platform === "ios" ? "Menlo" : "monospace";

  const jobKey = (job: BackgroundJobItem): string => `${runtimeId}:${job.id}`;

  const isExpanded = (job: BackgroundJobItem): boolean => {
    const key = jobKey(job);
    if (key in toggledOutput) return toggledOutput[key] === true;
    return jobs.length === 1 && job.canReadOutput;
  };

  const toggleOutput = (job: BackgroundJobItem): void => {
    const key = jobKey(job);
    const next = !isExpanded(job);
    setToggledOutput((previous) => ({ ...previous, [key]: next }));
  };

  const handleStop = (job: BackgroundJobItem): void => {
    if (!runtimeId || rosterClosed) return;
    const key = jobKey(job);
    if (inFlightStopsRef.current.has(key)) return;
    inFlightStopsRef.current.add(key);
    setStoppingKeys((previous) => ({ ...previous, [key]: true }));
    setStopErrors((previous) => {
      if (!(key in previous)) return previous;
      const next = { ...previous };
      delete next[key];
      return next;
    });
    void stopRpc({ agentId, runtimeId, jobId: job.id })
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
            [key]: "Job is no longer active.",
          }));
        }
      })
      .catch((error: unknown) => {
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

  const renderJobRow = (job: BackgroundJobItem) => {
    const key = jobKey(job);
    return (
      <JobRow
        key={key}
        agentId={agentId}
        runtimeId={runtimeId}
        job={job}
        now={now}
        expanded={isExpanded(job)}
        stopping={stoppingKeys[key] === true}
        rosterClosed={rosterClosed}
        stopError={stopErrors[key]}
        monospaceFont={monospaceFont}
        theme={theme}
        onToggleOutput={() => toggleOutput(job)}
        onStop={() => handleStop(job)}
      />
    );
  };

  return (
    <View
      style={{
        paddingHorizontal: 12,
        paddingVertical: 10,
        minWidth: layout.compact ? undefined : 320,
      }}
    >
      {!layout.compact || (readyRoster && readyRoster.supported) ? (
        <View
          style={{
            flexDirection: "row",
            alignItems: "center",
            justifyContent: "space-between",
            marginBottom: 10,
          }}
        >
          {!layout.compact ? (
            <Text
              accessibilityRole="header"
              style={{
                fontSize: 14,
                fontWeight: "600",
                color: theme.colors.foreground,
              }}
            >
              Jobs
            </Text>
          ) : null}
          {readyRoster && readyRoster.supported ? (
            <Text style={{ fontSize: 12, color: theme.colors.foregroundMuted }}>
              {formatJobsHeaderSummary(jobs)}
            </Text>
          ) : null}
        </View>
      ) : null}

      <ScrollView
        style={{ maxHeight: layout.compact ? 360 : 320 }}
        nestedScrollEnabled
      >
        {subscription.status === "error" ? (
          <View
            style={{
              borderWidth: 1,
              borderColor: theme.colors.border,
              borderRadius: 8,
              backgroundColor: theme.colors.surface1,
              padding: 10,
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
        ) : roster === null ? (
          <Text style={{ fontSize: 13, color: theme.colors.foregroundMuted }}>
            {subscription.status === "closed"
              ? "Job stream is unavailable."
              : "Loading jobs…"}
          </Text>
        ) : roster.state === "inactive" ? (
          <Text style={{ fontSize: 13, color: theme.colors.foregroundMuted }}>
            No active DSH session for this agent.
          </Text>
        ) : !roster.supported ? (
          <Text style={{ fontSize: 13, color: theme.colors.foregroundMuted }}>
            Background job inspection is unavailable in this DSH profile.
          </Text>
        ) : jobs.length === 0 ? (
          <Text style={{ fontSize: 13, color: theme.colors.foregroundMuted }}>
            No active jobs
          </Text>
        ) : (
          <>
            {rosterClosed ? (
              <Text
                style={{
                  fontSize: 12,
                  color: theme.colors.statusWarning,
                  marginBottom: 8,
                }}
              >
                Job stream closed. Reopen to refresh.
              </Text>
            ) : null}
            {activeJobs.map(renderJobRow)}
            {recentJobs.length > 0 ? (
              <>
                <Text
                  style={{
                    fontSize: 11,
                    fontWeight: "600",
                    color: theme.colors.foregroundMuted,
                    marginTop: activeJobs.length > 0 ? 4 : 0,
                    marginBottom: 6,
                  }}
                >
                  Recent
                </Text>
                {recentJobs.map(renderJobRow)}
              </>
            ) : null}
          </>
        )}
      </ScrollView>
    </View>
  );
}

/**
 * Creates a stable popover component bound to one pill controller.
 * Keeping the component identity fixed lets `addComposerPill.update` refresh labels
 * without triggering Paseo 0.16–0.19's popover auto-close behavior.
 */
export function createBackgroundJobsPopover(lifecycle: JobsPopoverLifecycle) {
  return function BackgroundJobsPopover(props: PluginButtonContentProps) {
    if (props.context !== "agent" || !props.agentId) return null;
    return (
      <AgentBackgroundJobsPopover
        key={props.agentId}
        agentId={props.agentId}
        theme={props.theme}
        layout={props.layout}
        lifecycle={lifecycle}
      />
    );
  };
}
