import {
  ReviewExecutionError,
} from "./types.ts";
import type { ExtensionContext } from "@earendil-works/pi-coding-agent";
import {
  buildClassifierTranscript,
  commandExpansionLimitExceeded,
  executionText,
  parseDecision,
  DecisionSchemaError,
  type ModelDecision,
} from "../policy.ts";
import type {
  BoundaryRequest,
  BoundaryReview,
  BoundaryReviewerContext,
} from "../broker/index.ts";
import type {
  CompletionMessage,
  Config,
  ReviewAttemptObservation,
  ReviewAttemptStatus,
  ReviewErrorClass,
  ReviewExecutionSummary,
  ReviewFailureStage,
  ReviewResult,
  ReviewerMeta,
  ReviewerRuntime,
  ReviewerTelemetryEvent,
} from "./types.ts";
import { FORMAT_RETRY_INSTRUCTION } from "./consts.ts";
import { sanitizeErrorDetail } from "./audit.ts";
import {
  applyReviewerInputBudget,
  preflightPart,
  reviewPreflight,
  reviewerRequestView,
  sharedReviewContext,
  textFromAssistant,
} from "./input.ts";
import {
  abortableDelay,
  abortableOperation,
  classifyProviderFailure,
  endpointHost,
  incrementError,
  isFormatError,
  isRetryableError,
  modelCall,
  normalizedStopReason,
  observedUsage,
  parseErrorClass,
  requestModelForAuth,
  resolveApiKeyAndHeaders,
  resolveReviewerMeta,
  retryDelayMs,
  reviewerSessionId,
  type ProviderAttemptMetadata,
  type ReviewerResolver,
} from "./provider.ts";

export async function complete(
  ctx: ExtensionContext,
  config: Config,
  request: BoundaryRequest,
  reviewerContext?: BoundaryReviewerContext,
  resolve: ReviewerResolver = resolveReviewerMeta,
  observe?: (event: ReviewerTelemetryEvent) => void,
): Promise<ReviewResult> {
  const started = Date.now();
  const selectedTranscript = buildClassifierTranscript(
    ctx.sessionManager.buildContextEntries(),
    config,
    {
      ...request,
      trustedRetryOriginalRequestId:
        reviewerContext?.userOverride?.originalRequestId,
    },
  );
  const transcript = applyReviewerInputBudget(
    request,
    selectedTranscript,
    reviewerContext,
    config.maxReviewerInputTokens,
  );
  const sharedContext = sharedReviewContext(
    request,
    transcript,
    reviewerContext,
  );
  const preflight = reviewPreflight(
    request,
    transcript,
    reviewerContext,
    sharedContext,
    config.maxReviewerInputTokens,
  );
  // Hard denies already ran on the raw text plus bounded payloads. An
  // incomplete expansion must reach the human terminal, even with a trusted
  // reviewer-retry override. The older display-truncation fallback can still
  // be lifted by that override.
  const deferralReason = commandExpansionLimitExceeded(request)
    ? "Nested command expansion exceeds the local scan budget; a human must decide."
    : reviewerRequestView(request).fullCommandTruncated && !reviewerContext?.userOverride
      ? "The complete command exceeds the reviewer input bound and was truncated; a human must decide."
      : undefined;
  if (deferralReason) {
    const deferredSummary: ReviewExecutionSummary = {
      attempts: [],
      errorCounts: {},
      durationMs: Date.now() - started,
      transcript,
      preflight,
    };
    return {
      decision: {
        outcome: "defer",
        risk_level: "high",
        user_authorization: "unknown",
        rationale: deferralReason,
      },
      attempts: 0,
      retryErrors: [],
      durationMs: deferredSummary.durationMs,
      transcript,
      summary: deferredSummary,
    };
  }
  const deadlineAt = started + config.timeoutMs;
  const controller = new AbortController();
  const onSessionAbort = () => controller.abort();
  if (ctx.signal?.aborted) controller.abort();
  else ctx.signal?.addEventListener("abort", onSessionAbort, { once: true });
  let timeoutFired = false;
  const timeout = setTimeout(() => {
    timeoutFired = true;
    controller.abort();
  }, Math.max(0, deadlineAt - Date.now()));
  const attempts: ReviewAttemptObservation[] = [];
  const errorCounts: ReviewExecutionSummary["errorCounts"] = {};

  const summary = (): ReviewExecutionSummary => ({
    attempts,
    errorCounts,
    durationMs: Date.now() - started,
    transcript,
    preflight,
  });

  try {
    // A budget preflight failure is a sizing estimate, not a safety verdict.
    // When a human explicitly authorized this exact retry, their decision
    // must not be vetoed by an estimator: proceed with the truncated
    // evidence and let the reviewer see the override. The failureCode stays
    // on the transcript for observability.
    if (transcript.failureCode && !reviewerContext?.userOverride) {
      incrementError(errorCounts, transcript.failureCode);
      throw new ReviewExecutionError(
        transcript.failureCode,
        summary(),
      );
    }
    if (controller.signal.aborted) {
      incrementError(errorCounts, "abort");
      throw new ReviewExecutionError("abort", summary());
    }
    let meta: ReviewerMeta;
    try {
      meta = await abortableOperation(resolve(ctx, config), controller.signal);
    } catch {
      const errorClass = controller.signal.aborted
        ? timeoutFired ? "timeout" : "abort"
        : "model_resolution";
      incrementError(errorCounts, errorClass);
      throw new ReviewExecutionError(errorClass, summary());
    }
    let lastError: unknown;
    let lastErrorClass: ReviewErrorClass = "unknown";
    let failureStage: ReviewFailureStage | undefined;
    let failureDetail: string | undefined;
    const retryErrors: ReviewErrorClass[] = [];
    const maxAttempts = Math.min(config.retries + 1, 2);
    const formatRetryFitsBudget =
      preflight.total.estimatedTokens +
        preflightPart(`\n\n${FORMAT_RETRY_INSTRUCTION}`).estimatedTokens <=
      config.maxReviewerInputTokens;
    let formatRetry = false;
    let outputBudget = config.maxTokens;
    const retryBudget = config.retryMaxTokens ?? outputBudget;
    for (let attempt = 1; attempt <= maxAttempts; attempt++) {
      let runtime: ReviewerRuntime;
      try {
        const auth = await abortableOperation(
          resolveApiKeyAndHeaders(ctx, meta.model),
          controller.signal,
        );
        const model = requestModelForAuth(meta.model, auth);
        runtime = {
          ...meta,
          model,
          auth,
          sessionId: reviewerSessionId(ctx, config, model, auth),
        };
      } catch (error) {
        lastError = error;
        lastErrorClass = controller.signal.aborted
          ? timeoutFired ? "timeout" : "abort"
          : "authentication";
        failureStage = "credential_resolution";
        failureDetail = lastErrorClass === "authentication"
          ? sanitizeErrorDetail(
              error instanceof Error ? error.message : String(error),
            )
          : undefined;
        retryErrors.push(lastErrorClass);
        incrementError(errorCounts, lastErrorClass);
        break;
      }
      if (controller.signal.aborted) {
        lastErrorClass = timeoutFired ? "timeout" : "abort";
        retryErrors.push(lastErrorClass);
        incrementError(errorCounts, lastErrorClass);
        break;
      }

      const attemptStarted = Date.now();
      let message: CompletionMessage | undefined;
      let status: ReviewAttemptStatus = "transport_failure";
      let errorClass: ReviewErrorClass = "unknown";
      let decision: ModelDecision | undefined;
      let attemptError: unknown;
      const providerMetadata: ProviderAttemptMetadata = {};
      try {
        const remainingMs = deadlineAt - Date.now();
        if (remainingMs <= 0) {
          timeoutFired = true;
          controller.abort();
          throw new Error("review deadline exhausted");
        }
        message = await modelCall(
          runtime,
          config,
          controller,
          sharedContext,
          outputBudget,
          remainingMs,
          formatRetry,
          providerMetadata,
        );
        if (message.stopReason !== "stop") {
          if (message.stopReason === "aborted") {
            status = timeoutFired ? "timeout" : "abort";
            errorClass = timeoutFired ? "timeout" : "abort";
          } else {
            status = message.stopReason === "error"
              ? "transport_failure"
              : "non_stop";
            errorClass = message.stopReason === "length"
              ? "output_limit"
              : message.stopReason === "error"
                ? classifyProviderFailure(message, undefined, providerMetadata)
                : "provider_stop";
          }
          throw new Error("reviewer returned a non-stop response");
        }
        const text = textFromAssistant(message);
        if (!text) {
          status = "format_error";
          errorClass = "empty_output";
          throw new Error("reviewer returned empty output");
        }
        try {
          decision = parseDecision(text);
        } catch (error) {
          status = "format_error";
          errorClass = parseErrorClass(error);
          throw error;
        }
        status = "success";
        errorClass = "none";
      } catch (error) {
        lastError = error;
        attemptError = error;
        if (controller.signal.aborted) {
          status = timeoutFired ? "timeout" : "abort";
          errorClass = timeoutFired ? "timeout" : "abort";
        } else if (errorClass === "unknown") {
          errorClass = classifyProviderFailure(
            message,
            error,
            providerMetadata,
          );
        }
      }
      const usage = observedUsage(message);
      const delayMs = retryDelayMs(errorClass, providerMetadata);
      const willRetry =
        !decision &&
        (errorClass === "output_limit"
          ? retryBudget > outputBudget
          : isRetryableError(errorClass)) &&
        (!isFormatError(errorClass) || formatRetryFitsBudget) &&
        attempt < maxAttempts &&
        !controller.signal.aborted &&
        deadlineAt - Date.now() > delayMs;
      const observation: ReviewAttemptObservation = {
        attempt: attempts.length + 1,
        model: message?.responseModel || `${meta.model.provider}/${meta.model.id}`,
        status,
        errorClass,
        stopReason: normalizedStopReason(message?.stopReason),
        durationMs: Date.now() - attemptStarted,
        willRetry,
        outputBudget,
        ...(attemptError instanceof DecisionSchemaError ? { schemaIssue: attemptError.issue } : {}),
        usageAvailability: usage.availability,
        usage: usage.usage,
        ...(providerMetadata.status !== undefined
          ? { httpStatus: providerMetadata.status }
          : {}),
        endpointSource: runtime.auth.baseUrl ? "credential" : "catalog",
      };
      attempts.push(observation);
      // Provider error text is only meaningful for provider failures, not for
      // our own format/stop checks or local timeouts. A provider error message
      // wins; a thrown error is used only when no message came back.
      const errorDetail = status === "transport_failure"
        ? sanitizeErrorDetail(
            message
              ? message.errorMessage
              : attemptError instanceof Error
                ? attemptError.message
                : undefined,
          )
        : undefined;
      const host = endpointHost(runtime.model.baseUrl);
      observe?.({
        type: "review_attempt",
        requestId: request.id,
        surface: request.surface,
        ...observation,
        ...(errorDetail ? { errorDetail } : {}),
        ...(host ? { endpointHost: host } : {}),
      });
      if (decision) {
        return {
          decision,
          attempts: attempts.length,
          retryErrors,
          durationMs: Date.now() - started,
          transcript,
          summary: summary(),
        };
      }
      lastErrorClass = errorClass;
      failureStage = "provider_response";
      failureDetail = undefined;
      retryErrors.push(errorClass);
      incrementError(errorCounts, errorClass);
      if (controller.signal.aborted) break;
      if (!willRetry) break;
      if (errorClass === "output_limit") outputBudget = retryBudget;
      formatRetry = isFormatError(errorClass);
      try {
        await abortableDelay(delayMs, controller.signal);
      } catch {
        lastErrorClass = timeoutFired ? "timeout" : "abort";
        incrementError(errorCounts, lastErrorClass);
        break;
      }
    }
    void lastError;
    throw new ReviewExecutionError(lastErrorClass, {
      ...summary(),
      ...(failureStage ? { failureStage } : {}),
      ...(failureDetail ? { failureDetail } : {}),
    });
  } finally {
    clearTimeout(timeout);
    ctx.signal?.removeEventListener("abort", onSessionAbort);
  }
}

export function modelDecisionToBoundaryReview(
  decision: ModelDecision,
): BoundaryReview {
  return {
    outcome: decision.outcome,
    riskLevel: decision.risk_level,
    userAuthorization: decision.user_authorization,
    rationale: decision.rationale,
  };
}

export function currentTurnScope(ctx: ExtensionContext): string {
  const userMessages = ctx.sessionManager
    .buildContextEntries()
    .filter((entry) => {
      if (!entry || typeof entry !== "object" || Array.isArray(entry)) {
        return false;
      }
      const message = (entry as unknown as Record<string, unknown>).message;
      return (
        Boolean(message) &&
        typeof message === "object" &&
        !Array.isArray(message) &&
        (message as Record<string, unknown>).role === "user"
      );
    }).length;
  return `${ctx.sessionManager.getSessionId()}:${userMessages}`;
}

export function denialLabel(
  denial: {
    request: BoundaryRequest;
    review: BoundaryReview;
  },
  index: number,
): string {
  const target =
    denial.request.resolvedPath ??
    denial.request.path ??
    denial.request.destination ??
    executionText(denial.request) ??
    denial.request.toolName ??
    denial.request.operation;
  const compact = String(target).replace(/\s+/g, " ").slice(0, 90);
  return `${index + 1}. ${denial.request.surface}: ${compact} — ${denial.review.rationale.slice(0, 70)}`;
}
