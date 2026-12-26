import { Ajv2020 } from "ajv/dist/2020.js";
import type { ErrorObject, ValidateFunction } from "ajv";

const isBrowser = typeof window !== "undefined";

function isCodegenBlockedError(message: string): boolean {
  return (
    message.includes("Content Security Policy") ||
    message.includes("unsafe-eval") ||
    message.includes("Evaluating a string as JavaScript")
  );
}

/** Required-field gate when AJV codegen is blocked by enforced CSP in production builds. */
export function validateDocumentClientSafe(
  schema: Record<string, unknown>,
  document: Record<string, unknown>,
): string | null {
  const required = Array.isArray(schema.required)
    ? schema.required.filter((key): key is string => typeof key === "string")
    : [];
  for (const key of required) {
    const value = document[key];
    if (value === undefined || value === null || value === "") {
      return `missing required property: ${key}`;
    }
  }
  return null;
}

function compileClientSafeValidator(schema: object): ValidateFunction {
  const schemaRecord = schema as Record<string, unknown>;
  const validate = ((data: unknown): boolean => {
    if (data == null || typeof data !== "object" || Array.isArray(data)) {
      validate.errors = [{ message: "document must be an object" } as ErrorObject];
      return false;
    }
    const err = validateDocumentClientSafe(schemaRecord, data as Record<string, unknown>);
    if (err) {
      validate.errors = [{ message: err } as ErrorObject];
      return false;
    }
    validate.errors = null;
    return true;
  }) as ValidateFunction;
  validate.errors = null;
  return validate;
}

function registerCatalogDefs(ajv: Ajv2020, schema: Record<string, unknown>): void {
  const defs = schema.$defs;
  if (defs == null || typeof defs !== "object" || Array.isArray(defs)) return;
  for (const [key, def] of Object.entries(defs as Record<string, unknown>)) {
    if (def == null || typeof def !== "object" || Array.isArray(def)) continue;
    const defRecord = def as Record<string, unknown>;
    const canonicalId =
      typeof defRecord.$id === "string" && defRecord.$id.length > 0 ? defRecord.$id : key;
    try {
      ajv.addSchema({ ...defRecord, $id: canonicalId }, canonicalId);
      if (key !== canonicalId) {
        ajv.addSchema({ ...defRecord, $id: key }, key);
      }
    } catch {
      // Id already registered from an ancestor fragment — still register bundle key alias when needed.
      if (key !== canonicalId) {
        try {
          ajv.addSchema({ ...defRecord, $id: key }, key);
        } catch {
          /* ignore duplicate */
        }
      }
    }
  }
}

export function compileSchemaValidator(schema: object): ValidateFunction {
  if (isBrowser) {
    return compileClientSafeValidator(schema);
  }
  try {
    const ajv = new Ajv2020({ allErrors: true, strict: false });
    if (schema != null && typeof schema === "object" && !Array.isArray(schema)) {
      registerCatalogDefs(ajv, schema as Record<string, unknown>);
    }
    return ajv.compile(schema);
  } catch (e) {
    const message = e instanceof Error ? e.message : "";
    if (isCodegenBlockedError(message)) {
      return compileClientSafeValidator(schema);
    }
    throw e;
  }
}

const ajv = new Ajv2020({ allErrors: true, strict: false });

export function validationMessage(errors: ErrorObject[] | null | undefined): string {
  return ajv.errorsText(errors ?? undefined, { dataVar: "document" }) || "validation failed";
}
