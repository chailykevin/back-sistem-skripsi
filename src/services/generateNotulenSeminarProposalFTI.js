const path = require("node:path");
const { escapeHtml } = require("./shared/html.js");
const { imageToDataUrl, renderNormalizedSignature } = require("./shared/images.js");
const { renderPdf } = require("./shared/pdf.js");
const templatePath = path.join(__dirname, "../templates/notulen-seminar-proposal-fti/template.html");
const cssPath = path.join(__dirname, "../templates/notulen-seminar-proposal-fti/template.css");

function renderNote(note) {
  return note === null || note === undefined || note === ""
    ? ""
    : escapeHtml(note).replaceAll("\n", "<br />");
}

async function renderTemplate(template, data) {
  if (!["Diterima", "Tidak Diterima"].includes(data.hasilSeminar)) {
    throw new TypeError('hasilSeminar must be "Diterima" or "Tidak Diterima".');
  }

  const [logoFTI, signature] = await Promise.all([
    imageToDataUrl("assets/logo-FTI.png"),
    renderNormalizedSignature(data.penguji.signatureBase64, "Tanda tangan penguji"),
  ]);
  const values = {
    "{{logoFTI}}": logoFTI,
    "{{npm}}": data.mahasiswa.npm,
    "{{namaMahasiswa}}": data.mahasiswa.nama,
    "{{programStudi}}": data.mahasiswa.programStudi,
    "{{judulSkripsi}}": data.mahasiswa.judulSkripsi,
    "{{namaPembimbingPertama}}": data.pembimbing.pertama,
    "{{namaPembimbingKedua}}": data.pembimbing.kedua,
    "{{tanggalSidang}}": data.tanggalSeminar,
    "{{hasilSidang}}": data.hasilSeminar,
    "{{role}}": "Penguji",
    "{{namaPenguji}}": data.penguji.nama,
  };
  const html = Object.entries(values).reduce(
    (result, [placeholder, value]) =>
      result.replaceAll(placeholder, () => escapeHtml(value)),
    template,
  );
  return html
    .replace("{{note}}", () => renderNote(data.note))
    .replace("{{signature}}", signature);
}

async function generateNotulenSeminarProposalFTI(data) {
  return renderPdf({
    templatePath,
    cssPath,
    renderHtml: async (template) => renderTemplate(template, data),
  });
}

module.exports = {
  generateNotulenSeminarProposalFTI,
};
