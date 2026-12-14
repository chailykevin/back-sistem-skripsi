// The generators print whatever they get, so a missing name or field would come out as a blank on
// an official document. Call this with every printed field before rendering: it throws 400 naming
// the empty ones, like assertSignatures does for signatures, so nothing is generated or stored.
function isBlank(value) {
  return value == null || String(value).trim() === "";
}

function findMissingFields(fields) {
  return fields.filter((f) => isBlank(f.value));
}

function assertDocumentFields(documentName, fields) {
  const missing = findMissingFields(fields).map((f) => f.label);
  if (missing.length > 0) {
    const err = new Error(
      `${documentName} belum dapat dibuat karena data berikut kosong: ${missing.join(", ")}. Mohon hubungi admin untuk melengkapi data tersebut.`,
    );
    err.statusCode = 400;
    err.missingFields = missing;
    throw err;
  }
}

module.exports = { assertDocumentFields, findMissingFields };
