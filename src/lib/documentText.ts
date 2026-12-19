
import { createWorker, PSM } from "tesseract.js";
import { getDocument } from "pdfjs-dist/legacy/build/pdf.mjs";
import { createCanvas } from "@napi-rs/canvas";

export async function extractTextFromImage(
  buffer: Buffer,
): Promise<{ text: string; confidence: number }> {
  const worker = await createWorker("eng");

  try {
    await worker.setParameters({
      tessedit_pageseg_mode: PSM.SPARSE_TEXT,
      preserve_interword_spaces: "1",
    });

    const result = await worker.recognize(buffer);

    return {
      text: result.data.text,
      confidence: result.data.confidence,
    };
  } finally {
    await worker.terminate();
  }
}

type PdfTextItem = {
  str: string;
  transform: number[];
  width?: number;
};

function buildPositionedPdfText(items: PdfTextItem[]): string {
  const tokens = items
    .filter((item) => item.str.trim() && item.transform.length >= 6)
    .map((item) => ({
      text: item.str.trim(),
      x: item.transform[4],
      y: item.transform[5],
    }));

  if (!tokens.length) return "";

  const lines: typeof tokens[] = [];

  for (const token of tokens.sort((a, b) =>
    Math.abs(b.y - a.y) > 2 ? b.y - a.y : a.x - b.x
  )) {
    let line = lines.find(
      (existing) => Math.abs(existing[0].y - token.y) <= 2,
    );

    if (!line) {
      line = [];
      lines.push(line);
    }

    line.push(token);
  }

  return lines
    .map((line) => {
      line.sort((a, b) => a.x - b.x);

      const header = line.map((item) => item.text).join(" ").toLowerCase();
      const isHeader =
        /\bdate\b/.test(header) ||
        /\bdebit\b/.test(header) ||
        /\bcredit\b/.test(header);

      if (isHeader) {
        return line.map((item) => item.text).join(" ");
      }

      const dateIndex = line.findIndex((item) =>
        /^\d{1,2}[/-]\d{1,2}[/-]\d{2,4}$/.test(item.text),
      );

      if (dateIndex < 0) {
        return line.map((item) => item.text).join(" ");
      }

      const date = line[dateIndex].text;
      const descriptionItems = line.filter(
        (item, index) =>
          index !== dateIndex &&
          item.x >= 90 &&
          item.x < 280 &&
          !/^[\d,]+(?:\.\d{2})?$/.test(item.text),
      );

      const amounts = line.filter((item) =>
        item.x >= 280 && /^[\d,]+(?:\.\d{2})?$/.test(item.text),
      );

      const debit = amounts.find((item) => item.x >= 280 && item.x < 365);
      const credit = amounts.find((item) => item.x >= 365 && item.x < 450);
      const balance = amounts.find((item) => item.x >= 450);

      return [
        date,
        descriptionItems.map((item) => item.text).join(" "),
        debit?.text || "",
        credit?.text || "",
        balance?.text || "",
      ].join("\t");
    })
    .join("\n");
}

export async function extractTextFromPdf(
  buffer: Buffer,
): Promise<{
  text: string;
  confidence: number;
  pagesRead: number;
  totalPages: number;
}> {
  const pdf = await getDocument({
    data: new Uint8Array(buffer),
    useSystemFonts: true,
  }).promise;

  const pageCount = Math.min(pdf.numPages, 5);
  const nativePages: string[] = [];

  for (let pageNumber = 1; pageNumber <= pageCount; pageNumber++) {
    const page = await pdf.getPage(pageNumber);
    const content = await page.getTextContent();

    const items = content.items.filter(
      (item): item is typeof item & PdfTextItem =>
        "str" in item && "transform" in item,
    );

    nativePages.push(
      buildPositionedPdfText(items),
    );
  }

  const nativeText = nativePages.join("\n");

  const hasUsableNativeText =
    /\d{1,2}[/-]\d{1,2}[/-]\d{2,4}/.test(nativeText) &&
    /\d[\d,]*\.\d{2}/.test(nativeText);

  if (hasUsableNativeText) {
    return {
      text: nativeText,
      confidence: 100,
      pagesRead: pageCount,
      totalPages: pdf.numPages,
    };
  }

  const worker = await createWorker("eng+hin+guj");
  const extractedPages: string[] = [];
  const confidenceScores: number[] = [];

  try {
    for (let pageNumber = 1; pageNumber <= pageCount; pageNumber++) {
      const page = await pdf.getPage(pageNumber);
      const viewport = page.getViewport({ scale: 2 });

      const canvas = createCanvas(
        Math.ceil(viewport.width),
        Math.ceil(viewport.height),
      );

      const context = canvas.getContext("2d");

      await page.render({
        canvas: canvas as never,
        canvasContext: context as never,
        viewport,
      }).promise;

      const result = await worker.recognize(
        canvas.toBuffer("image/png"),
      );

      extractedPages.push(result.data.text);
      confidenceScores.push(result.data.confidence);
    }
  } finally {
    await worker.terminate();
  }

  return {
    text: extractedPages.join("\n"),
    confidence: confidenceScores.length
      ? confidenceScores.reduce((sum, score) => sum + score, 0) /
        confidenceScores.length
      : 0,
    pagesRead: pageCount,
    totalPages: pdf.numPages,
  };
}
