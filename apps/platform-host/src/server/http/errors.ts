import "server-only";

import { NextResponse } from "next/server";
import { DestroyedKeyError, KeyProviderSecurityError } from "../crypto/key-provider";
import {
  PortalBridgeMisconfiguredError,
  PortalForbiddenError,
  PortalMetaNotFoundError,
  PortalMetaConflictError,
  PortalMetaValidationError,
  PortalSessionDeniedError,
  PortalStepUpRequiredError,
  logPortalBridgeError,
  portalBridgeErrorMessage,
} from "../portal/bridge";
import { ExographConfigError, ExographRequestError } from "../portal/exograph";
import {
  buildStepUpRequiredBody,
  resolvePortalForbiddenBody,
  resolvePortalNotFoundBody,
} from "./errors-normalization";

export { resolvePortalForbiddenBody, resolvePortalNotFoundBody } from "./errors-normalization";

export function jsonError(status: number, error: string) {
  return NextResponse.json({ error }, { status });
}

export function mapPortalError(err: unknown) {
  if (err instanceof PortalBridgeMisconfiguredError) {
    return jsonError(503, "portal bridge is not configured");
  }
  if (err instanceof PortalSessionDeniedError) {
    return jsonError(401, err.message);
  }
  if (err instanceof PortalMetaNotFoundError) {
    return jsonError(404, resolvePortalNotFoundBody(err.message));
  }
  if (err instanceof PortalForbiddenError) {
    return jsonError(403, resolvePortalForbiddenBody(err.message));
  }
  if (err instanceof PortalStepUpRequiredError) {
    return NextResponse.json(buildStepUpRequiredBody(err.message), { status: 428 });
  }
  if (err instanceof PortalMetaValidationError) {
    return jsonError(400, err.message);
  }
  if (err instanceof PortalMetaConflictError) {
    return jsonError(409, err.message);
  }
  if (err instanceof DestroyedKeyError) {
    return jsonError(410, err.message);
  }
  if (err instanceof KeyProviderSecurityError) {
    logPortalBridgeError("portal crypto key provider", err);
    return jsonError(503, "field encryption key provider unavailable");
  }
  if (err instanceof ExographConfigError) {
    logPortalBridgeError("portal exograph config", err);
    return jsonError(503, err.message);
  }
  if (err instanceof ExographRequestError) {
    logPortalBridgeError("portal exograph request", err);
    return jsonError(502, err.message);
  }
  if (err instanceof Error && err.message && !err.message.includes("internal error")) {
    const friendly = portalBridgeErrorMessage(err);
    if (friendly !== err.message || err.message.length < 200) {
      logPortalBridgeError("portal route", err);
      return jsonError(500, friendly);
    }
  }
  logPortalBridgeError("portal route internal", err);
  return jsonError(500, "internal error");
}
