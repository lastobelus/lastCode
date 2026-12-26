import {
  OPEN_DOCKET_PEER_REQUESTS_ROUTE,
  OpenDocketPeerRequestsInput,
  OpenDocketPeerRequestsResult,
  type LastCodeOpenDocketRequestLink,
} from "@t3tools/contracts/lastcodeOpenDocket";
import { ProviderRequestKind } from "@t3tools/contracts/providerPolicy";
import type { EnvironmentId, ThreadId } from "@t3tools/contracts/baseSchemas";
import type { OrchestrationV2RuntimeRequest } from "@t3tools/contracts/orchestrationV2";
import { managedCapabilityDenial } from "@t3tools/contracts/managedPolicy";
import * as NodeSqliteClient from "@t3tools/shared/nodeSqliteClient";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as DateTime from "effect/DateTime";
import * as FetchHttpClient from "effect/http/FetchHttpClient";
import * as HttpClient from "effect/http/HttpClient";
import * as HttpClientRequest from "effect/http/HttpClientRequest";
import * as HttpRouter from "effect/http/HttpRouter";
import * as HttpServerRequest from "effect/http/HttpServerRequest";
import * as HttpServerResponse from "effect/http/HttpServerResponse";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";
import * as SqlClient from "effect/sql/SqlClient";
import * as ServerEnvironment from "../environment/ServerEnvironment.ts";
import { LINK_EXPIRES_AT_HEADER } from "../mcp/McpInvocationContext.ts";
import { McpClientAuthenticator } from "../mcp/McpHttpServer.ts";
import type { OrchestrationEffectStatusV2 } from "../orchestration-v2/EffectOutbox.ts";
import * as ProjectionStore from "../orchestration-v2/ProjectionStore.ts";
import * as ThreadManagement from "../orchestration-v2/ThreadManagementService.ts";
import * as PeerLinks from "../peer/PeerLinks.ts";
import { ServerSettingsService } from "../serverSettings.ts";

type ReadResult = OpenDocketPeerRequestsResult & { readonly environmentLabel: string | null };
type Target = Pick<LastCodeOpenDocketRequestLink, "environmentId" | "threadId" | "requests">;

export class OpenDocketRequests extends Context.Service<
  OpenDocketRequests,
  {
    readonly environmentId: EnvironmentId;
    readonly read: (target: Target) => Effect.Effect<ReadResult | null>;
  }
>()("t3/openDocket/OpenDocketRequests") {}

const isApproval = Schema.is(ProviderRequestKind);

function awaitsProviderSettlement(request: OrchestrationV2RuntimeRequest) {
  // OpenCode and Pi links need the agent to resolve the ask. Muse marks its final stage.
  const driver = request.nativeRequestRef?.driver;
  return (
    driver === "opencode" ||
    driver === "pi" ||
    (driver === "muse" && request.responseCapability.type === "live")
  );
}

export function requestStatus(
  request: OrchestrationV2RuntimeRequest,
  deliveryStatus?: OrchestrationEffectStatusV2,
) {
  if (request.status !== "resolved") {
    return { id: request.id, status: request.status, decision: null };
  }
  if (awaitsProviderSettlement(request)) {
    return { id: request.id, status: "unavailable" as const, decision: null };
  }
  if (request.responseCapability.type === "live" && deliveryStatus !== "succeeded") {
    const status =
      deliveryStatus === "pending" || deliveryStatus === "running" ? "pending" : "unavailable";
    return { id: request.id, status, decision: null } as const;
  }
  if (request.decision === "cancel") {
    return { id: request.id, status: "cancelled" as const, decision: null };
  }
  return { id: request.id, status: "answered" as const, decision: request.decision ?? null };
}

export const makeReadRequestStatus = Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;
  return Effect.fn("OpenDocketRequests.readRequestStatus")(function* (
    threadId: ThreadId,
    request: OrchestrationV2RuntimeRequest,
  ) {
    if (
      request.status !== "resolved" ||
      request.responseCapability.type !== "live" ||
      awaitsProviderSettlement(request)
    ) {
      return requestStatus(request);
    }
    // Cancelled and successful delivery rows are eventually pruned. A missing
    // row gives no evidence that the recorded reply reached the provider.
    const [delivery] = yield* sql<{ status: OrchestrationEffectStatusV2 }>`
      SELECT status FROM orchestration_v2_effect_outbox
      WHERE thread_id = ${threadId} AND effect_type = 'runtime-request.respond'
        AND json_extract(payload_json, '$.requestId') = ${request.id}
      ORDER BY rowid DESC
      LIMIT 1
    `.pipe(NodeSqliteClient.readOnly);
    return requestStatus(request, delivery?.status);
  });
});

const missingThread = { threadTitle: null, requests: [] } satisfies OpenDocketPeerRequestsResult;
const missingTarget = { ...missingThread, environmentLabel: null };

const makeLocalRead = Effect.gen(function* () {
  const threads = yield* ThreadManagement.ThreadManagementService;
  const projections = yield* ProjectionStore.ProjectionStoreV2;
  const readRequestStatus = yield* makeReadRequestStatus;
  return Effect.fn("OpenDocketRequests.readLocal")(function* ({
    threadId,
    requestIds,
  }: OpenDocketPeerRequestsInput) {
    const shell = yield* threads.getThreadShell(threadId);
    if (shell === null || shell.deletedAt !== null) return missingThread;
    const requests =
      requestIds === null
        ? (yield* threads.getThreadRecords(threadId, ["runtimeRequests"], {
            runtimeRequestStatuses: ["pending"],
          })).runtimeRequests.filter((request) => isApproval(request.kind))
        : yield* Effect.forEach(requestIds, (id) =>
            projections.getRuntimeRequest(threadId, id),
          ).pipe(Effect.map((results) => results.filter((request) => request !== undefined)));
    return {
      threadTitle: shell.title,
      requests: yield* Effect.forEach(requests, (request) => readRequestStatus(threadId, request)),
    };
  });
});

const decodeResult = Schema.decodeUnknownEffect(
  Schema.fromJsonString(OpenDocketPeerRequestsResult),
);

export const layer = Layer.effect(
  OpenDocketRequests,
  Effect.gen(function* () {
    const local = yield* makeLocalRead;
    const environment = yield* ServerEnvironment.ServerEnvironment;
    const environmentId = yield* environment.getEnvironmentId;
    const links = yield* PeerLinks.PeerLinks;
    const http = HttpClient.withScope(yield* HttpClient.HttpClient);

    const read = Effect.fn("OpenDocketRequests.read")(
      function* (target: Target) {
        const input = {
          threadId: target.threadId,
          requestIds: target.requests?.map(({ id }) => id) ?? null,
        };
        if (target.environmentId === null) {
          const result = yield* local(input);
          return { ...result, environmentLabel: (yield* environment.getDescriptor).label };
        }
        if (links.disabled !== undefined) return missingTarget;
        const remoteId = target.environmentId;
        const resolved = yield* Effect.result(links.resolve(remoteId, { refreshLabel: false }));
        if (resolved._tag === "Failure") {
          const reason = resolved.failure.reason;
          return reason === "unknown_link" || reason === "disabled" || reason === "self"
            ? missingTarget
            : null;
        }
        const { link, token, url } = resolved.success;
        const request = yield* HttpClientRequest.post(
          `${url}${OPEN_DOCKET_PEER_REQUESTS_ROUTE}`,
        ).pipe(
          HttpClientRequest.acceptJson,
          HttpClientRequest.bearerToken(token),
          HttpClientRequest.schemaBodyJson(OpenDocketPeerRequestsInput)(input),
        );
        return yield* Effect.gen(function* () {
          const response = yield* http
            .execute(request)
            .pipe(Effect.provideService(FetchHttpClient.RequestInit, { redirect: "manual" }));
          const expiry = Option.flatMap(
            Option.fromNullishOr(response.headers[LINK_EXPIRES_AT_HEADER]),
            DateTime.make,
          );
          if (Option.isSome(expiry)) yield* links.recordExpiry(remoteId, expiry.value);
          if (response.status !== 200) return null;
          const result = yield* decodeResult(yield* response.text);
          return { ...result, environmentLabel: link.label };
        }).pipe(Effect.timeout(PeerLinks.probeTimeout(url)));
      },
      Effect.scoped,
      Effect.orElseSucceed(() => null),
    );

    return OpenDocketRequests.of({ environmentId, read });
  }),
).pipe(Layer.provide(ProjectionStore.layer));

const headers = { "cache-control": "no-store" };
const empty = (status: number) => HttpServerResponse.empty({ status, headers });

export const routeLayer = Layer.unwrap(
  Effect.gen(function* () {
    const auth = yield* McpClientAuthenticator;
    const settings = yield* ServerSettingsService;
    const read = yield* makeLocalRead;
    const decode = HttpServerRequest.schemaBodyJson(OpenDocketPeerRequestsInput);
    const encode = HttpServerResponse.schemaJson(OpenDocketPeerRequestsResult);
    return HttpRouter.add(
      "POST",
      OPEN_DOCKET_PEER_REQUESTS_ROUTE,
      Effect.gen(function* () {
        const request = yield* HttpServerRequest.HttpServerRequest;
        if (request.headers.origin !== undefined) return empty(403);
        const invocation = yield* auth.authenticate(request);
        if (invocation === undefined) return empty(401);
        if (
          invocation.thread !== undefined ||
          invocation.client?.linked !== true ||
          !invocation.capabilities.has("orchestration") ||
          managedCapabilityDenial(settings.managedPolicy, "linkedEnvironments") !== undefined
        )
          return empty(403);
        const input = yield* Effect.option(decode);
        if (Option.isNone(input)) return empty(400);
        const result = yield* read(input.value);
        const response = yield* encode(result, { headers });
        const expiresAt = invocation.client.linkExpiresAt;
        return expiresAt === undefined
          ? response
          : HttpServerResponse.setHeader(
              response,
              LINK_EXPIRES_AT_HEADER,
              DateTime.formatIso(expiresAt),
            );
      }).pipe(Effect.orElseSucceed(() => empty(500))),
    );
  }),
).pipe(Layer.provide(ProjectionStore.layer));

export function observeLink(
  link: LastCodeOpenDocketRequestLink,
  result: ReadResult | null,
): LastCodeOpenDocketRequestLink {
  if (result === null || result.threadTitle === null) {
    return {
      ...link,
      requests:
        link.requests?.map((request) =>
          request.status === "pending" ? { ...request, status: "unavailable" } : request,
        ) ?? null,
    };
  }
  const observations = new Map(
    result.requests.map(({ id, status, decision }) => [id, { id, status, decision }] as const),
  );
  return {
    ...link,
    environmentLabel: result.environmentLabel,
    threadTitle: result.threadTitle,
    requests:
      link.requests === null
        ? result.requests
            .filter((request) => request.status === "pending")
            .map(({ id, status, decision }) => ({ id, status, decision }))
        : link.requests.map((request) => {
            const observation = observations.get(request.id);
            // A delivery record can be pruned after we have stored its confirmed answer.
            if (request.status === "answered" && observation?.status === "unavailable") {
              return request;
            }
            return (
              observation ??
              (request.status === "pending" ? { ...request, status: "unavailable" } : request)
            );
          }),
  };
}
