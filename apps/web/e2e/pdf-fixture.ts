/**
 * e2e で偽の sendo が返す PDF を作る（docs/decisions/pdf.md）。ページごとに、見出しの文字（埋め込まない
 * Helvetica）と、リンクの注釈を置ける。日本語のページは、フォントを埋め込まない CID フォント（Adobe-Japan1、
 * UniJIS-UCS2-H）で書き、PDF.js が CMap を付属のデータから取るようにする。
 *
 * 文字はすべて ASCII（日本語は 16 進の文字列）で書くので、オフセットは文字の数で数えられる
 */

export interface PdfFixturePage {
  /** ページの見出し（ASCII） */
  text?: string;
  /** 日本語の文字（UCS-2 で書く。フォントを埋め込まない） */
  japanese?: string;
  /** ページに置くリンクの注釈。y は下からの位置（PDF の単位） */
  links?: { uri?: string; javascript?: string; y: number }[];
}

const WIDTH = 612;
const HEIGHT = 792;

export function pdfFixture(pages: PdfFixturePage[]): Uint8Array {
  const objects: string[] = [];
  const add = (body: string): number => {
    objects.push(body);
    return objects.length;
  };
  const catalog = add("");
  const pagesId = add("");
  const helvetica = add("<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica >>");
  const descriptor = add(
    "<< /Type /FontDescriptor /FontName /KozMinPr6N-Regular /Flags 6 /FontBBox [0 -141 1000 859] /ItalicAngle 0 /Ascent 859 /Descent -141 /CapHeight 700 /StemV 80 >>",
  );
  const cidFont = add(
    `<< /Type /Font /Subtype /CIDFontType0 /BaseFont /KozMinPr6N-Regular /CIDSystemInfo << /Registry (Adobe) /Ordering (Japan1) /Supplement 6 >> /FontDescriptor ${descriptor} 0 R /DW 1000 >>`,
  );
  const japaneseFont = add(
    `<< /Type /Font /Subtype /Type0 /BaseFont /KozMinPr6N-Regular /Encoding /UniJIS-UCS2-H /DescendantFonts [${cidFont} 0 R] >>`,
  );
  const kids: number[] = [];
  for (const page of pages) {
    const lines: string[] = [];
    if (page.text !== undefined) {
      lines.push(`BT /F1 36 Tf 72 ${HEIGHT - 120} Td (${escapePdfText(page.text)}) Tj ET`);
    }
    if (page.japanese !== undefined) {
      const hex = [...page.japanese]
        .map((char) => (char.codePointAt(0) ?? 0).toString(16).padStart(4, "0"))
        .join("");
      lines.push(`BT /F2 36 Tf 72 ${HEIGHT - 200} Td <${hex}> Tj ET`);
    }
    // 描いたことが画素で分かるよう、ページの下に黒い四角を描く
    lines.push(`0 0 0 rg 72 72 200 40 re f`);
    const stream = lines.join("\n");
    const content = add(`<< /Length ${stream.length} >>\nstream\n${stream}\nendstream`);
    const annots = (page.links ?? []).map((link) => {
      const action =
        link.uri !== undefined
          ? `<< /S /URI /URI (${escapePdfText(link.uri)}) >>`
          : `<< /S /JavaScript /JS (${escapePdfText(link.javascript ?? "")}) >>`;
      return add(
        `<< /Type /Annot /Subtype /Link /Rect [72 ${link.y} 372 ${link.y + 40}] /Border [0 0 0] /A ${action} >>`,
      );
    });
    kids.push(
      add(
        `<< /Type /Page /Parent ${pagesId} 0 R /MediaBox [0 0 ${WIDTH} ${HEIGHT}] /Resources << /Font << /F1 ${helvetica} 0 R /F2 ${japaneseFont} 0 R >> >> /Contents ${content} 0 R${annots.length > 0 ? ` /Annots [${annots.map((id) => `${id} 0 R`).join(" ")}]` : ""} >>`,
      ),
    );
  }
  objects[catalog - 1] = `<< /Type /Catalog /Pages ${pagesId} 0 R >>`;
  objects[pagesId - 1] =
    `<< /Type /Pages /Kids [${kids.map((id) => `${id} 0 R`).join(" ")}] /Count ${kids.length} >>`;

  let out = "%PDF-1.7\n";
  const offsets: number[] = [];
  objects.forEach((body, index) => {
    offsets.push(out.length);
    out += `${index + 1} 0 obj\n${body}\nendobj\n`;
  });
  const xref = out.length;
  out += `xref\n0 ${objects.length + 1}\n0000000000 65535 f \n`;
  for (const offset of offsets) out += `${String(offset).padStart(10, "0")} 00000 n \n`;
  out += `trailer\n<< /Size ${objects.length + 1} /Root ${catalog} 0 R >>\nstartxref\n${xref}\n%%EOF\n`;
  return new TextEncoder().encode(out);
}

function escapePdfText(text: string): string {
  return text.replace(/[\\()]/g, (char) => `\\${char}`);
}
