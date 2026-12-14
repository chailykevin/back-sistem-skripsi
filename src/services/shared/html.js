/** Escapes dynamic text and attribute values before inserting them into HTML. */
function escapeHtml(value) {
  return String(value ?? "").replace(/[&<>'"]/g, (character) => ({
    "&": "&amp;",
    "<": "&lt;",
    ">": "&gt;",
    "'": "&#39;",
    '"': "&quot;",
  })[character]);
}

/**
 * Replaces a placeholder map after escaping every value. The replacement is a function because in a
 * plain string "$&", "$'" and "$$" have a special meaning, and a typed $ would come out wrong.
 */
function replacePlaceholders(template, values) {
  return Object.entries(values).reduce(
    (html, [placeholder, value]) => html.replaceAll(placeholder, () => escapeHtml(value)),
    template,
  );
}

module.exports = {
  escapeHtml,
  replacePlaceholders,
};
