// A2A 0.3 as another spelling of 1.0: the same tasks under the names and shapes 0.3 gave them. CrewAI, Strands and ADK
// for TypeScript speak it.

type Json = Record<string, any>;

/** The 1.0 method each 0.3 method became. */
export const V0_3_METHODS: Readonly<Record<string, string>> = {
  "message/send": "SendMessage",
  "message/stream": "SendStreamingMessage",
  "tasks/get": "GetTask",
  "tasks/cancel": "CancelTask",
  "tasks/resubscribe": "SubscribeToTask",
  "tasks/pushNotificationConfig/set": "CreateTaskPushNotificationConfig",
  "tasks/pushNotificationConfig/get": "GetTaskPushNotificationConfig",
  "tasks/pushNotificationConfig/list": "ListTaskPushNotificationConfigs",
  "tasks/pushNotificationConfig/delete": "DeleteTaskPushNotificationConfig",
  "agent/getAuthenticatedExtendedCard": "GetExtendedAgentCard",
};

/** 0.3 asked whether to wait; 1.0 asks whether not to. */
export const fromV0_3Params = (params: Json): Json =>
  params.configuration?.blocking === false ? { ...params, configuration: { ...params.configuration, returnImmediately: true } } : params;

const part = (value: Json): Json => ("text" in value ? { kind: "text", text: value.text } : { kind: "data", data: value.data });

const message = ({ role, parts, ...rest }: Json): Json => ({ kind: "message", ...rest, role: role === "ROLE_USER" ? "user" : "agent", parts: parts.map(part) });

/** `TASK_STATE_INPUT_REQUIRED` was `input-required`. */
const stateOf = (state: string): string => state.replace("TASK_STATE_", "").toLowerCase().replaceAll("_", "-");

const status = (value: Json): Json => ({ ...value, state: stateOf(value.state), ...(value.message === undefined ? {} : { message: message(value.message) }) });

const artifact = (value: Json): Json => ({ ...value, parts: value.parts.map(part) });

const task = (value: Json): Json => ({ kind: "task", ...value, status: status(value.status), artifacts: value.artifacts.map(artifact), history: value.history.map(message) });

/** A 1.0 result (a task, or one frame of a stream) as 0.3 says it. */
export function toV0_3(result: Json): Json {
  if (result.task !== undefined) return task(result.task);
  if (result.artifactUpdate !== undefined) return { kind: "artifact-update", ...result.artifactUpdate, artifact: artifact(result.artifactUpdate.artifact) };
  if (result.statusUpdate !== undefined) {
    // 0.3 marks a stream's last status; 1.0 lets the state say it.
    return { kind: "status-update", ...result.statusUpdate, status: status(result.statusUpdate.status), final: result.statusUpdate.status.state !== "TASK_STATE_WORKING" };
  }
  return task(result);
}

/** The fields a 0.3 client reads, beside the ones a 1.0 client does: neither minds the other's. */
export const v0_3CardFields = (url: string, bearerAuth: boolean): Json => ({
  url,
  preferredTransport: "JSONRPC",
  protocolVersion: "0.3.0",
  ...(bearerAuth ? { security: [{ bearer: [] }] } : {}),
});
