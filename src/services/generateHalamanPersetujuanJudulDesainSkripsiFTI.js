const path = require("node:path");
const { escapeHtml } = require("./shared/html.js");
const { renderNormalizedSignature } = require("./shared/images.js");
const fs = require("node:fs/promises");
const puppeteer = require("puppeteer");
const templatePath = path.join(__dirname, "../templates/halaman-persetujuan-judul-desain-skripsi-fti/template.html");
const cssPath = path.join(__dirname, "../templates/halaman-persetujuan-judul-desain-skripsi-fti/template.css");

function renderPyramidTitle(title) {
  const words = String(title).trim().split(/\s+/).filter(Boolean);
  if (words.length < 4) return escapeHtml(title);

  const lineCount = words.length > 7 || title.length > 55 ? 3 : 2;
  const targetRatios = lineCount === 3 ? [0.42, 0.33, 0.25] : [0.56, 0.44];
  const targetLength = words.join(" ").length;
  let bestLines = null;
  let bestScore = Number.POSITIVE_INFINITY;

  function tryPartitions(startIndex, lines) {
    if (lines.length === lineCount - 1) {
      const candidate = [...lines, words.slice(startIndex).join(" ")];
      if (candidate.some((line) => !line)) return;
      const lengths = candidate.map((line) => line.length);
      const score =
        lengths.reduce(
          (total, length, index) =>
            total + (length - targetLength * targetRatios[index]) ** 2,
          0,
        ) +
        lengths
          .slice(1)
          .reduce(
            (total, length, index) =>
              total + Math.max(0, length - lengths[index]) ** 2 * 20,
            0,
          );
      if (score < bestScore) {
        bestLines = candidate;
        bestScore = score;
      }
      return;
    }

    for (
      let endIndex = startIndex + 1;
      endIndex < words.length;
      endIndex += 1
    ) {
      tryPartitions(endIndex, [
        ...lines,
        words.slice(startIndex, endIndex).join(" "),
      ]);
    }
  }

  tryPartitions(0, []);
  return bestLines.map((line) => `<span>${escapeHtml(line)}</span>`).join("");
}

/**
 * Runs in the browser page. When a line of renderPyramidTitle is wider than the page, lays the
 * title out again in as few lines as it needs, longer lines first and no word alone if avoidable.
 */
function fitTitle() {
  const heading = document.querySelector("h1");
  const currentLines = heading.children.length
    ? [...heading.children].map((line) => line.textContent)
    : [heading.textContent.trim().replace(/\s+/g, " ")];
  const maxWidth = heading.getBoundingClientRect().width;
  // Measured as real page text: canvas widths differ slightly from what is printed.
  const probe = heading.appendChild(document.createElement("span"));
  probe.style.position = "absolute";
  // Share of the page width; above 1 doesn't fit.
  const measure = (text) => {
    probe.textContent = text;
    return probe.getBoundingClientRect().width / maxWidth;
  };
  const fits = currentLines.every((line) => measure(line) <= 1);
  if (fits) {
    probe.remove();
    return;
  }

  // A word wider than the page is cut after "-" or "/", and what is still too wide in equal parts.
  function breakWord(word) {
    if (measure(word) <= 1) return [word];
    return word.split(/(?<=[-/])/).flatMap((part) => {
      const characters = Array.from(part);
      let size = characters.length;
      let cuts = [part];
      for (let count = 2; size > 1 && cuts.some((cut) => measure(cut) > 1); count += 1) {
        size = Math.ceil(characters.length / count);
        cuts = [];
        for (let i = 0; i < characters.length; i += size) {
          cuts.push(characters.slice(i, i + size).join(""));
        }
      }
      return cuts;
    });
  }
  const pieces = currentLines
    .join(" ")
    .split(" ")
    .flatMap((word) =>
      breakWord(word).map((text, index) => ({ text, space: index ? "" : " " })),
    );

  // linesFrom[start]: every line that can begin at that piece, shortest first.
  const linesFrom = pieces.map((_, start) => {
    const lines = [];
    let text = "";
    for (let end = start; end < pieces.length; end += 1) {
      text += (end > start ? pieces[end].space : "") + pieces[end].text;
      const width = measure(text);
      if (end > start && width > 1) break;
      lines.push({ text, width, start, next: end + 1 });
    }
    return lines;
  });

  let lineCount = 0;
  for (let start = 0; start < pieces.length; lineCount += 1) {
    start = linesFrom[start].at(-1).next;
  }
  const averageWidth = measure(currentLines.join(" ")) / lineCount;

  // Best way to lay out the pieces after `line`; memoized, so long titles stay fast.
  const memo = new Map();
  function bestAfter(line, linesLeft) {
    if (line.next === pieces.length) {
      return linesLeft === 0 ? { score: 0, lines: [] } : null;
    }
    if (linesLeft === 0) return null;
    const key = `${line.start}-${line.next}-${linesLeft}`;
    if (memo.has(key)) return memo.get(key);
    let best = null;
    for (const candidate of linesFrom[line.next]) {
      const rest = bestAfter(candidate, linesLeft - 1);
      if (!rest) continue;
      const isAlone = candidate.next - candidate.start === 1;
      const score =
        rest.score +
        (isAlone ? 1000 : 0) +
        (candidate.width - averageWidth) ** 2 +
        Math.max(0, candidate.width - line.width) ** 2 * 20;
      if (!best || score < best.score) {
        best = { score, lines: [candidate.text, ...rest.lines] };
      }
    }
    memo.set(key, best);
    return best;
  }

  const { lines } = bestAfter({ start: -1, next: 0, width: 1 }, lineCount);
  heading.replaceChildren(
    ...lines.map((line) => {
      const span = document.createElement("span");
      span.textContent = line;
      return span;
    }),
  );
}

/** Runs in the browser page. Shrinks the gaps between sections when a long title needs the room. */
function fitOnePage() {
  const sheet = document.querySelector(".page");
  const footer = document.querySelector("footer");
  const style = getComputedStyle(sheet);
  const limit =
    parseFloat(style.minHeight) - parseFloat(style.paddingBottom) - 1;
  const bottomAt = (gapScale) => {
    sheet.style.setProperty("--gap-scale", gapScale);
    return footer.getBoundingClientRect().bottom;
  };
  const fullBottom = bottomAt(1);
  if (fullBottom <= limit) return;
  const smallestBottom = bottomAt(0);
  bottomAt(
    Math.max(0, (limit - smallestBottom) / (fullBottom - smallestBottom)),
  );
}

async function renderTemplate(template, data) {
  const [
    signatureMahasiswa,
    signaturePembimbingPertama,
    signaturePembimbingKedua,
    signatureKetuaProgramStudi,
  ] = await Promise.all([
    renderNormalizedSignature(data.mahasiswa.signatureBase64, "Tanda tangan mahasiswa"),
    renderNormalizedSignature(
      data.pembimbing.pertama.signatureBase64,
      "Tanda tangan pembimbing pertama",
    ),
    renderNormalizedSignature(
      data.pembimbing.kedua.signatureBase64,
      "Tanda tangan pembimbing kedua",
    ),
    renderNormalizedSignature(
      data.ketuaProgramStudi.signatureBase64,
      "Tanda tangan ketua program studi",
    ),
  ]);
  const values = {
    "{{namaMahasiswa}}": data.mahasiswa.nama,
    "{{npm}}": data.mahasiswa.npm,
    "{{namaPembimbingPertama}}": data.pembimbing.pertama.nama,
    "{{namaPembimbingKedua}}": data.pembimbing.kedua.nama,
    "{{namaKetuaProgramStudi}}": data.ketuaProgramStudi.nama,
    "{{programStudi}}": data.programStudi,
    "{{programStudiFooter}}": data.programStudi.toUpperCase(),
    "{{tahun}}": data.tahun,
  };
  const html = Object.entries(values).reduce(
    (result, [placeholder, value]) =>
      result.replaceAll(placeholder, () => escapeHtml(value)),
    template,
  );
  return html
    .replace(
      "{{judulSkripsi}}",
      () => renderPyramidTitle(data.judulSkripsi.toUpperCase()),
    )
    .replace("{{signatureMahasiswa}}", signatureMahasiswa)
    .replace("{{signaturePembimbingPertama}}", signaturePembimbingPertama)
    .replace("{{signaturePembimbingKedua}}", signaturePembimbingKedua)
    .replace("{{signatureKetuaProgramStudi}}", signatureKetuaProgramStudi);
}

async function generateHalamanPersetujuanJudulDesainSkripsiFTI(data) {
  const [template, css] = await Promise.all([
    fs.readFile(templatePath, "utf8"),
    fs.readFile(cssPath, "utf8"),
  ]);
  const browser = await puppeteer.launch();
  try {
    const page = await browser.newPage();
    await page.setContent(await renderTemplate(template, data), {
      waitUntil: "load",
    });
    await page.addStyleTag({ content: css });
    await page.evaluate(fitTitle);
    await page.evaluate(fitOnePage);
    return await page.pdf({
      preferCSSPageSize: true,
      printBackground: true,
      margin: { top: "0", right: "0", bottom: "0", left: "0" },
    });
  } finally {
    await browser.close();
  }
}

module.exports = {
  generateHalamanPersetujuanJudulDesainSkripsiFTI,
};
