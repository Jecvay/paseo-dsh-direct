import type { PluginButtonContentProps } from "@getpaseo/plugin/client";
import { ScrollView } from "@getpaseo/plugin/client/ui";
import { useEffect, useRef, useState } from "react";
import { Pressable, Text, View } from "react-native";
import {
  isBackgroundJobActive,
  type BackgroundJobItem,
} from "../shared/background-jobs.js";
import { formatJobsHeaderSummary } from "./background-jobs-model.js";
import {
  JobOutputPreview,
  JobRosterClosedBanner,
  JobRosterFallback,
  JobStatusMeta,
  JobStopButton,
  monospaceFontForPlatform,
  useAgentJobsRoster,
  useJobStopper,
} from "./background-jobs-shared-ui.js";

export interface OpenJobPanelTarget {
  workspaceId: string;
  agentId: string;
  jobId: string;
  /** Roster generation the job id came from; the host reuses ids across runtimes. */
  runtimeId?: string;
}

interface JobsPopoverLifecycle {
  onOpen(agentId: string): void;
  onClose(agentId: string): void;
  canOpenJobPanel?: (workspaceId: string) => boolean;
  onOpenJobPanel?: (target: OpenJobPanelTarget) => boolean | Promise<boolean>;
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
  onOpenPanel,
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
  onOpenPanel?: () => void;
  onStop: () => void;
}) {
  const active = isBackgroundJobActive(job.status);
  const note = active ? job.progress : job.detail;
  const secondaryButtonStyle = {
    borderWidth: 1,
    borderColor: theme.colors.border,
    borderRadius: 6,
    paddingHorizontal: 8,
    paddingVertical: 4,
    backgroundColor: theme.colors.surface2,
  };
  const secondaryTextStyle = {
    fontSize: 12,
    fontWeight: "500" as const,
    color: theme.colors.foreground,
  };

  const summaryBlock = (
    <>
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
      <JobStatusMeta job={job} now={now} theme={theme} />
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
    </>
  );

  const hasActions = Boolean(onOpenPanel || job.canReadOutput || job.canStop);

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
      {onOpenPanel ? (
        <Pressable
          accessibilityRole="button"
          accessibilityHint="Opens job details in panel"
          onPress={onOpenPanel}
        >
          {summaryBlock}
        </Pressable>
      ) : (
        <View>{summaryBlock}</View>
      )}

      {hasActions ? (
        <View
          style={{
            flexDirection: "row",
            flexWrap: "wrap",
            alignItems: "center",
            gap: 6,
            marginTop: 8,
          }}
        >
          {onOpenPanel ? (
            <Pressable
              accessibilityRole="button"
              accessibilityLabel={`Open panel for ${job.label}`}
              onPress={onOpenPanel}
              style={secondaryButtonStyle}
            >
              <Text style={secondaryTextStyle}>Panel</Text>
            </Pressable>
          ) : null}
          {job.canReadOutput ? (
            <Pressable
              accessibilityRole="button"
              accessibilityLabel={
                expanded ? `Hide output for ${job.label}` : `Show output for ${job.label}`
              }
              onPress={onToggleOutput}
              style={secondaryButtonStyle}
            >
              <Text style={secondaryTextStyle}>{expanded ? "Hide" : "Output"}</Text>
            </Pressable>
          ) : null}
          <JobStopButton
            job={job}
            stopping={stopping}
            rosterClosed={rosterClosed}
            onStop={onStop}
            theme={theme}
          />
        </View>
      ) : null}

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
  workspaceId,
  agentId,
  theme,
  layout,
  closePopover,
  lifecycle,
}: {
  workspaceId: string;
  agentId: string;
  theme: PluginButtonContentProps["theme"];
  layout: PluginButtonContentProps["layout"];
  closePopover: () => void;
  lifecycle: JobsPopoverLifecycle;
}) {
  const [toggledOutput, setToggledOutput] = useState<Record<string, boolean>>({});
  const [openError, setOpenError] = useState<string | null>(null);
  const openingPanelRef = useRef(false);
  const mountedRef = useRef(true);

  useEffect(() => {
    mountedRef.current = true;
    lifecycle.onOpen(agentId);
    return () => {
      mountedRef.current = false;
      lifecycle.onClose(agentId);
    };
  }, [agentId, lifecycle]);

  const { subscription, roster, rosterClosed, readyRoster, jobs, runtimeId, now } =
    useAgentJobsRoster(agentId);
  const activeJobs: BackgroundJobItem[] = [];
  const recentJobs: BackgroundJobItem[] = [];
  for (const job of jobs) {
    if (isBackgroundJobActive(job.status)) activeJobs.push(job);
    else recentJobs.push(job);
  }

  const { isStopping, stopErrorFor, stopJob } = useJobStopper(
    agentId,
    runtimeId,
    rosterClosed,
  );
  const monospaceFont = monospaceFontForPlatform(layout.platform);
  const canOpenPanelNow = (): boolean =>
    Boolean(
      lifecycle.onOpenJobPanel &&
        (lifecycle.canOpenJobPanel
          ? lifecycle.canOpenJobPanel(workspaceId)
          : workspaceId.trim().length > 0),
    );
  const canOpenPanel = canOpenPanelNow();
  const hasJobs = Boolean(readyRoster && readyRoster.supported && jobs.length > 0);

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

  const openPanelFor = (jobId: string): void => {
    const openJobPanel = lifecycle.onOpenJobPanel;
    if (openingPanelRef.current || !openJobPanel || !canOpenPanelNow()) return;
    openingPanelRef.current = true;
    setOpenError(null);
    void Promise.resolve()
      .then(() => openJobPanel({ workspaceId, agentId, jobId, runtimeId }))
      .then((opened) => {
        if (!mountedRef.current) return;
        if (opened) {
          try {
            closePopover();
          } catch {
            // The panel is already open; keep the pill usable if the host close fails.
            openingPanelRef.current = false;
          }
          return;
        }
        openingPanelRef.current = false;
        setOpenError("Could not open the jobs panel. Try again from the Jobs pill.");
      })
      .catch((error: unknown) => {
        if (!mountedRef.current) return;
        openingPanelRef.current = false;
        setOpenError(
          `Could not open the jobs panel: ${error instanceof Error ? error.message : String(error)}`,
        );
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
        stopping={isStopping(job.id)}
        rosterClosed={rosterClosed}
        stopError={stopErrorFor(job.id)}
        monospaceFont={monospaceFont}
        theme={theme}
        onToggleOutput={() => toggleOutput(job)}
        onOpenPanel={canOpenPanel ? () => openPanelFor(job.id) : undefined}
        onStop={() => stopJob(job.id)}
      />
    );
  };

  return (
    <View
      style={{
        paddingHorizontal: 12,
        paddingVertical: 10,
        minWidth: layout.compact ? undefined : 340,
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

      {openError ? (
        <Text
          style={{
            fontSize: 12,
            color: theme.colors.statusDanger,
            marginBottom: 8,
          }}
        >
          {openError}
        </Text>
      ) : null}

      <ScrollView
        style={{ maxHeight: layout.compact ? 360 : 320 }}
        nestedScrollEnabled
      >
        {!hasJobs ? (
          <JobRosterFallback
            subscription={subscription}
            roster={roster}
            rosterClosed={rosterClosed}
            theme={theme}
          />
        ) : (
          <>
            <JobRosterClosedBanner visible={rosterClosed} theme={theme} />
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
 * without re-registering the pill and triggering the host's popover auto-close.
 */
export function createBackgroundJobsPopover(lifecycle: JobsPopoverLifecycle) {
  return function BackgroundJobsPopover(props: PluginButtonContentProps) {
    if (props.context !== "agent" || !props.agentId) return null;
    return (
      <AgentBackgroundJobsPopover
        key={props.agentId}
        workspaceId={props.workspaceId}
        agentId={props.agentId}
        theme={props.theme}
        layout={props.layout}
        closePopover={props.close}
        lifecycle={lifecycle}
      />
    );
  };
}
