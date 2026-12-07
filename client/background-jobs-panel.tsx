import type {
  PluginAgentPanelProps,
  PluginTab,
} from "@getpaseo/plugin/client";
import { ScrollView } from "@getpaseo/plugin/client/ui";
import { useEffect, useRef, useState } from "react";
import { Pressable, Text, View } from "react-native";
import { isBackgroundJobActive } from "../shared/background-jobs.js";
import {
  formatJobsHeaderSummary,
  pickSelectedJob,
  readJobTabState,
  resolvePanelJobSelection,
  type PersistedJobTabState,
  type SelectedJobStore,
} from "./background-jobs-model.js";
import {
  JobOutputPreview,
  JobRosterClosedBanner,
  JobRosterFallback,
  JobStatusMeta,
  JobStopButton,
  monospaceFontForPlatform,
  statusBadgeColors,
  useAgentJobsRoster,
  useJobStopper,
} from "./background-jobs-shared-ui.js";

type JobPanelParams = PluginAgentPanelProps["params"] & {
  readonly jobId?: string;
};

type JobPanelProps = Omit<PluginAgentPanelProps, "params" | "tab"> & {
  readonly params?: Readonly<JobPanelParams>;
  readonly tab?: Partial<PluginTab>;
};

function buildTabStatePayload(
  jobId: string,
  appliedRevision: number | undefined,
): { jobId: string; appliedRevision?: number } {
  return appliedRevision !== undefined ? { jobId, appliedRevision } : { jobId };
}

function AgentBackgroundJobPanel({
  agentId,
  paramJobId,
  revision,
  tab,
  theme,
  layout,
  selectedJobs,
}: {
  agentId: string;
  paramJobId: string | undefined;
  revision: number;
  tab: Partial<PluginTab> | undefined;
  theme: PluginAgentPanelProps["theme"];
  layout: PluginAgentPanelProps["layout"];
  selectedJobs: SelectedJobStore;
}) {
  const tabRef = useRef(tab);
  tabRef.current = tab;
  const hasTabSetState = typeof tab?.setState === "function";
  const rawTabState = tab?.state;

  // Hold optimistic/local tab state keyed to the host `tab.state` snapshot it was
  // written against so async or no-op `tab.setState` implementations never roll back
  // chip clicks or loop re-writes, while also serving hosts without `tab.setState`.
  const [pendingTabState, setPendingTabState] = useState<{
    readonly baseRaw: unknown;
    readonly state: PersistedJobTabState;
  } | null>(null);
  const tabState =
    pendingTabState && (!hasTabSetState || pendingTabState.baseRaw === rawTabState)
      ? pendingTabState.state
      : readJobTabState(rawTabState);

  const [storeJobId, setStoreJobId] = useState<string | undefined>(() =>
    selectedJobs.get(agentId),
  );

  useEffect(() => {
    setStoreJobId(selectedJobs.get(agentId));
    return selectedJobs.subscribe(agentId, () => {
      setStoreJobId(selectedJobs.get(agentId));
    });
  }, [agentId, selectedJobs]);

  const { jobId: preferredJobId, applyParam, rebaseRevision } = resolvePanelJobSelection({
    paramJobId,
    revision,
    storeJobId,
    tabState,
  });

  const persistTabState = (jobId: string, appliedRevision: number | undefined): void => {
    if (tabState.jobId === jobId && tabState.appliedRevision === appliedRevision) {
      return;
    }
    const payload = buildTabStatePayload(jobId, appliedRevision);
    setPendingTabState({ baseRaw: tabRef.current?.state, state: payload });
    tabRef.current?.setState?.(payload);
  };

  // Apply explicit Paseo 0.20+ `params.jobId` when `revision` advances past `appliedRevision`,
  // rebase `appliedRevision` after app reload (`revision` resets to 0), and persist store changes.
  useEffect(() => {
    if (applyParam && paramJobId) {
      selectedJobs.select(agentId, paramJobId);
      persistTabState(paramJobId, revision);
      return;
    }
    if (rebaseRevision && preferredJobId) {
      persistTabState(preferredJobId, revision);
      return;
    }
    if (storeJobId && storeJobId !== tabState.jobId) {
      persistTabState(storeJobId, tabState.appliedRevision);
    }
  }, [
    agentId,
    applyParam,
    hasTabSetState,
    paramJobId,
    preferredJobId,
    rebaseRevision,
    revision,
    selectedJobs,
    storeJobId,
    tabState.appliedRevision,
    tabState.jobId,
  ]);

  const selectJobInTab = (jobId: string): void => {
    selectedJobs.select(agentId, jobId);
    persistTabState(
      jobId,
      paramJobId !== undefined ? revision : tabState.appliedRevision,
    );
  };

  const { subscription, roster, rosterClosed, readyRoster, jobs, runtimeId, now } =
    useAgentJobsRoster(agentId);
  const { isStopping, stopErrorFor, stopJob } = useJobStopper(
    agentId,
    runtimeId,
    rosterClosed,
  );
  const monospaceFont = monospaceFontForPlatform(layout.platform);
  const hasJobs = Boolean(readyRoster && readyRoster.supported && jobs.length > 0);
  const selectedJob = hasJobs ? pickSelectedJob(jobs, preferredJobId) : undefined;
  const active = selectedJob ? isBackgroundJobActive(selectedJob.status) : false;
  const note = selectedJob ? (active ? selectedJob.progress : selectedJob.detail) : undefined;
  const stopError = selectedJob ? stopErrorFor(selectedJob.id) : undefined;

  return (
    <View
      style={{
        flex: 1,
        minHeight: 0,
        backgroundColor: theme.colors.surface0,
        paddingHorizontal: 14,
        paddingVertical: 12,
      }}
    >
      <View
        style={{
          flexDirection: "row",
          alignItems: "center",
          justifyContent: "space-between",
          marginBottom: 10,
        }}
      >
        <Text
          accessibilityRole="header"
          style={{
            fontSize: 14,
            fontWeight: "600",
            color: theme.colors.foreground,
          }}
        >
          Background jobs
        </Text>
        {readyRoster && readyRoster.supported ? (
          <Text style={{ fontSize: 12, color: theme.colors.foregroundMuted }}>
            {formatJobsHeaderSummary(jobs)}
          </Text>
        ) : null}
      </View>

      {!selectedJob ? (
        <JobRosterFallback
          subscription={subscription}
          roster={roster}
          rosterClosed={rosterClosed}
          theme={theme}
          errorPadding={12}
        />
      ) : (
        <>
          <JobRosterClosedBanner visible={rosterClosed} theme={theme} />

          {jobs.length > 1 ? (
            <ScrollView
              horizontal
              style={{ flexGrow: 0, flexShrink: 0, marginBottom: 10 }}
              showsHorizontalScrollIndicator={false}
            >
              <View accessibilityRole="tablist" style={{ flexDirection: "row", gap: 6 }}>
                {jobs.map((job) => {
                  const selected = job.id === selectedJob.id;
                  const chipBadge = statusBadgeColors(job.status, theme);
                  return (
                    <Pressable
                      key={job.id}
                      accessibilityRole="tab"
                      accessibilityLabel={`Inspect ${job.label}`}
                      accessibilityState={{ selected }}
                      onPress={() => selectJobInTab(job.id)}
                      style={{
                        flexDirection: "row",
                        alignItems: "center",
                        gap: 6,
                        maxWidth: 220,
                        borderWidth: 1,
                        borderColor: selected ? theme.colors.accent : theme.colors.border,
                        borderRadius: 6,
                        paddingHorizontal: 8,
                        paddingVertical: 5,
                        backgroundColor: selected
                          ? theme.colors.surface2
                          : theme.colors.surface1,
                      }}
                    >
                      <View
                        style={{
                          width: 7,
                          height: 7,
                          borderRadius: 4,
                          backgroundColor:
                            job.status === "running"
                              ? theme.colors.accent
                              : chipBadge.color,
                        }}
                      />
                      <Text
                        numberOfLines={1}
                        style={{
                          fontFamily: monospaceFont,
                          fontSize: 11,
                          color: theme.colors.foreground,
                          flexShrink: 1,
                        }}
                      >
                        {job.label}
                      </Text>
                    </Pressable>
                  );
                })}
              </View>
            </ScrollView>
          ) : null}

          <View
            style={{
              borderWidth: 1,
              borderColor: theme.colors.border,
              borderRadius: 8,
              backgroundColor: theme.colors.surface1,
              padding: 10,
              marginBottom: 10,
            }}
          >
            <View
              style={{
                flexDirection: "row",
                alignItems: "flex-start",
                justifyContent: "space-between",
                gap: 10,
              }}
            >
              <View style={{ flex: 1, minWidth: 0 }}>
                <Text
                  selectable
                  numberOfLines={6}
                  style={{
                    fontFamily: monospaceFont,
                    fontSize: 12,
                    lineHeight: 18,
                    fontWeight: "500",
                    color: theme.colors.foreground,
                  }}
                >
                  {selectedJob.label}
                </Text>
                <JobStatusMeta job={selectedJob} now={now} theme={theme} />
                {note ? (
                  <Text
                    selectable
                    numberOfLines={4}
                    style={{
                      fontSize: 11,
                      lineHeight: 16,
                      color: theme.colors.foregroundMuted,
                      marginTop: 4,
                    }}
                  >
                    {note}
                  </Text>
                ) : null}
              </View>

              <JobStopButton
                job={selectedJob}
                stopping={isStopping(selectedJob.id)}
                rosterClosed={rosterClosed}
                onStop={() => stopJob(selectedJob.id)}
                theme={theme}
                paddingHorizontal={10}
                paddingVertical={5}
              />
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
          </View>

          {selectedJob.canReadOutput ? (
            <JobOutputPreview
              key={`${runtimeId}:${selectedJob.id}`}
              agentId={agentId}
              runtimeId={runtimeId}
              jobId={selectedJob.id}
              active={active}
              monospaceFont={monospaceFont}
              theme={theme}
              fillHeight
            />
          ) : (
            <View
              style={{
                borderWidth: 1,
                borderColor: theme.colors.border,
                borderRadius: 6,
                backgroundColor: theme.colors.surface1,
                padding: 10,
              }}
            >
              <Text
                style={{ fontSize: 12, color: theme.colors.foregroundMuted }}
              >
                Output preview is unavailable for this job.
              </Text>
            </View>
          )}
        </>
      )}
    </View>
  );
}

/**
 * Creates a resident agent panel (`dsh-job`) for inspecting live background job logs
 * in a desktop side-by-side split pane (Paseo 0.19+) or right-hand Explorer column (Paseo 0.16–0.18).
 */
export function createBackgroundJobPanel(selectedJobs: SelectedJobStore) {
  return function BackgroundJobPanel(props: JobPanelProps) {
    const rawAgentId = props.params?.agentId || props.agentId;
    if (!rawAgentId) return null;
    const paramJobId =
      typeof props.params?.jobId === "string" && props.params.jobId.trim().length > 0
        ? props.params.jobId.trim()
        : undefined;
    const revision =
      typeof props.revision === "number" && Number.isFinite(props.revision)
        ? props.revision
        : 0;
    return (
      <AgentBackgroundJobPanel
        key={rawAgentId}
        agentId={rawAgentId}
        paramJobId={paramJobId}
        revision={revision}
        tab={props.tab}
        theme={props.theme}
        layout={props.layout}
        selectedJobs={selectedJobs}
      />
    );
  };
}
