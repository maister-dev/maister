// S4.7 / D9 step 10: the schema floor the cut-over leaves behind refuses
// writers by CLASS, not by trust. Every binary that may write a preservation
// lane record declares this capability on its session; a binary that predates
// the floor never does, and the lane table's writer gate refuses it naming the
// class it saw. Raising the floor is a new value here and a new migration that
// requires it — never a relaxation of the gate.

export const WRITER_CAPABILITY_SETTING = "maister.writer_capability";
export const AGENT_PREPARATION_WRITER_CAPABILITY = "v2";
export const EXECUTION_AB_WRITER_CAPABILITY = "execution-ab-1";

export const REMOTE_PROJECT_WRITER_SQL =
  "SET maister.remote_project_source_writer = 'v1'; SET maister.remote_project_ops_writer = 'v1'";
export const REMOTE_OPERATIONAL_WRITER_SETTING =
  "maister.remote_operational_writer";
export const REMOTE_OPERATIONAL_WRITER_CAPABILITY = "v1";

export const ISOLATION_WRITER_SETTING = "maister.isolation_writer";
export const ISOLATION_WRITER_CAPABILITY = "v1";

export const DIRECT_TASK_ASSIGNMENT_WRITER_SETTING =
  "maister.direct_task_assignment_writer";
export const DIRECT_TASK_ASSIGNMENT_WRITER_CAPABILITY = "v1";
export const PROJECT_AGENT_WORK_HISTORY_WRITER_SETTING =
  "maister.project_agent_work_history_writer";
export const PROJECT_AGENT_WORK_HISTORY_WRITER_CAPABILITY = "v1";
export const PROJECT_AGENT_CONVERSATION_WRITER_SETTING =
  "maister.project_agent_conversation_writer";
export const PROJECT_AGENT_CONVERSATION_WRITER_CAPABILITY = "v1";

type SessionClient = { query(text: string): Promise<unknown> };

// `SET` takes no bind parameters; both halves are compile-time constants.
export async function declareWriterCapability(
  client: SessionClient,
): Promise<void> {
  await client.query(
    `SET ${WRITER_CAPABILITY_SETTING} = '${EXECUTION_AB_WRITER_CAPABILITY}'; SET ${TASK_QUALIFICATION_WRITER_SETTING} = '${TASK_QUALIFICATION_WRITER_CAPABILITY}'; SET maister.agent_preparation_writer = '${AGENT_PREPARATION_WRITER_CAPABILITY}'; SET ${TASK_LAUNCH_WRITER_SETTING} = '${TASK_LAUNCH_WRITER_CAPABILITY}'; SET ${SCRATCH_INPUT_DELIVERY_WRITER_SETTING} = '${SCRATCH_INPUT_DELIVERY_WRITER_CAPABILITY}'; ${REMOTE_PROJECT_WRITER_SQL}; SET ${REMOTE_OPERATIONAL_WRITER_SETTING} = '${REMOTE_OPERATIONAL_WRITER_CAPABILITY}'; SET ${ISOLATION_WRITER_SETTING} = '${ISOLATION_WRITER_CAPABILITY}'; SET ${DIRECT_TASK_ASSIGNMENT_WRITER_SETTING} = '${DIRECT_TASK_ASSIGNMENT_WRITER_CAPABILITY}'; SET ${PROJECT_AGENT_WORK_HISTORY_WRITER_SETTING}='${PROJECT_AGENT_WORK_HISTORY_WRITER_CAPABILITY}'; SET ${PROJECT_AGENT_CONVERSATION_WRITER_SETTING}='${PROJECT_AGENT_CONVERSATION_WRITER_CAPABILITY}'`,
  );
}

export const TASK_QUALIFICATION_WRITER_SETTING =
  "maister.task_qualification_writer";
export const TASK_QUALIFICATION_WRITER_CAPABILITY = "v1";
export const TASK_LAUNCH_WRITER_SETTING = "maister.task_launch_writer";
export const TASK_LAUNCH_WRITER_CAPABILITY = "v3";
export const SCRATCH_INPUT_DELIVERY_WRITER_SETTING =
  "maister.scratch_input_delivery_writer";
export const SCRATCH_INPUT_DELIVERY_WRITER_CAPABILITY = "v1";

// Set with set_config(..., true) only inside claim-aware transactions.
export const AGENT_EVENT_WRITER_SETTING = "maister.agent_event_claim_writer";
export const AGENT_EVENT_WRITER_CAPABILITY = "v1";
