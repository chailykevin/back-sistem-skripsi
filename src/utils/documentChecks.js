const {
  NAMA_GANDA,
  assertSignatures,
  findMissingSignatures,
  throwInactiveMahasiswa,
} = require("./signature");
const { assertDocumentFields, findMissingFields } = require("./documentFields");

// One ordered list of what a step's documents need, used twice: assertDocumentChecks blocks the step
// (throws on the first failing check) and collectDocumentProblems lists everything that is missing for
// the early warning on the page. Never write a second list for a warning.
//
// signatures: [{ role, nama, signatureImage, kind, nidn? }]  nidn: the dosen it belongs to, so one
//             missing signature needed in several places is listed once
// fields:     [{ label, value, fixBy? }]  fixBy: who can fill it in, ADMIN (default) or MAHASISWA
const signaturesCheck = (signatures) => ({ signatures });
const fieldsCheck = (documentName, fields) => ({ documentName, fields });
// Setup data the rest depends on, blocked with its own message.
const setupCheck = (message, fields) => ({ message, fields });
// active: mahasiswaAccountActive's answer
const activeMahasiswaCheck = ({ npm, nama, active }) => ({ inactiveMahasiswa: active === false, npm, nama });

function assertDocumentChecks(checks) {
  for (const check of checks) {
    if (check.signatures) {
      assertSignatures(check.signatures);
    } else if (check.message) {
      if (findMissingFields(check.fields).length > 0) {
        throw Object.assign(new Error(check.message), { statusCode: 400 });
      }
    } else if (check.fields) {
      assertDocumentFields(check.documentName, check.fields);
    } else if (check.inactiveMahasiswa) {
      throwInactiveMahasiswa(check.npm, check.nama);
    }
  }
}

const NO_PROBLEMS = Object.freeze({ missingSignatures: [], missingFields: [] });

function collectDocumentProblems(checks) {
  const signatures = new Map();
  const fields = new Map();
  for (const check of checks) {
    if (check.inactiveMahasiswa) {
      // The signature lookups skip inactive accounts, so "Mahasiswa" fails the signature check as
      // well; the account is the real reason, so it takes that place.
      signatures.set("Mahasiswa", {
        role: "Mahasiswa",
        nama: check.nama ?? "",
        kind: "MAHASISWA_TIDAK_AKTIF",
      });
    }
    for (const missing of findMissingSignatures(check.signatures ?? [])) {
      const key = missing.nidn ?? missing.role;
      if (signatures.has(key)) continue;
      signatures.set(key, {
        role: missing.role,
        nama: missing.nama ?? "",
        kind: missing.signatureImage === NAMA_GANDA ? "NAMA_GANDA" : missing.kind,
      });
    }
    for (const { label, fixBy = "ADMIN" } of findMissingFields(check.fields ?? [])) {
      if (!fields.has(label)) fields.set(label, { label, fixBy });
    }
  }
  return { missingSignatures: [...signatures.values()], missingFields: [...fields.values()] };
}

// For a read: `loadChecks` returns the checks. A record the documents need but that doesn't exist makes
// the loader throw (4xx), which is one more problem to show, not a reason for the page to fail.
async function earlyWarnings(loadChecks) {
  try {
    return collectDocumentProblems(await loadChecks());
  } catch (err) {
    if (!(err.statusCode >= 400 && err.statusCode < 500)) throw err;
    return { missingSignatures: [], missingFields: [{ label: err.message, fixBy: "ADMIN" }] };
  }
}

module.exports = {
  signaturesCheck,
  fieldsCheck,
  setupCheck,
  activeMahasiswaCheck,
  assertDocumentChecks,
  collectDocumentProblems,
  earlyWarnings,
  NO_PROBLEMS,
};
