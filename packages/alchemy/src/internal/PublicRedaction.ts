// The `Redaction` door's names. `Convex` takes its namespace from this module
// rather than from `../Redaction.ts`, because the build adds the namespace
// object as an extra export to whichever module is imported as one.
export {
  CredentialTooLong,
  Credentials,
  make,
  redact,
  redaction,
} from "./Redaction.js";
