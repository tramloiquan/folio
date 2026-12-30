//////////////////////////////////////////////////////////////////////
// CONSTANTS
//////////////////////////////////////////////////////////////////////

/** The size of each made page, in points: A4. */
export const PAGE_WIDTH = 595;
export const PAGE_HEIGHT = 842;

/** A call that a script of a hostile PDF would make, which the test page listens for. */
export const HOSTILE_SIGNAL = "hostile_pdf_ran";

//////////////////////////////////////////////////////////////////////
// TYPES
//////////////////////////////////////////////////////////////////////

/** One page to make: its drawing commands, and more entries of its dictionary and its resources. */
interface PageParts {
  readonly content: string;
  readonly resources?: string;
  readonly entries?: string;
  readonly size?: readonly [number, number];
}

/** What a whole file holds beside its pages: more objects from number 10 on, and more entries. */
interface FileParts {
  readonly objects?: readonly string[];
  readonly catalog?: string;
  readonly trailer?: string;
}

//////////////////////////////////////////////////////////////////////
// AUXILIARY FUNCTIONS
//////////////////////////////////////////////////////////////////////

/**
 * - Writes a stream object
 *
 * @param content - the bytes of the stream, one character for each
 * @param entries - more entries of its dictionary
 * @returns the text of the object
 * @example
 * Input: streamOf("BT ET")
 * Output: "<< /Length 5  >>\nstream\nBT ET\nendstream"
 */
function streamOf(content: string, entries = ""): string {
  return `<< /Length ${String(content.length)} ${entries} >>\nstream\n${content}\nendstream`;
}

/**
 * - Builds a PDF from its pages, with one font named F1, a stand-in for
 *   Helvetica that the file does not carry
 *
 * @param pages - the pages
 * @param parts - what the file holds beside them
 * @returns the bytes of the file
 * @example
 * Input: buildPdf([{ content: "BT /F1 12 Tf 72 700 Td (Hi) Tj ET" }])
 * Output: a PDF of one page with the word Hi
 */
export function buildPdf(
  pages: readonly PageParts[],
  parts: FileParts = {},
): ArrayBuffer {
  const extras = parts.objects ?? [];
  const firstPage = 10 + extras.length;
  const objects = new Map<number, string>([
    [1, `<< /Type /Catalog /Pages 2 0 R ${parts.catalog ?? ""} >>`],
    [
      2,
      `<< /Type /Pages /Count ${String(pages.length)} /Kids [${pages
        .map((_page, index) => `${String(firstPage + 2 * index)} 0 R`)
        .join(" ")}] >>`,
    ],
    [
      3,
      "<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica /Encoding /WinAnsiEncoding >>",
    ],
  ]);
  extras.forEach((object, index) => objects.set(10 + index, object));
  pages.forEach((page, index) => {
    const [width, height] = page.size ?? [PAGE_WIDTH, PAGE_HEIGHT];
    const number = firstPage + 2 * index;
    objects.set(
      number,
      `<< /Type /Page /Parent 2 0 R /MediaBox [0 0 ${String(width)} ${String(height)}] ` +
        `/Contents ${String(number + 1)} 0 R /Resources << /Font << /F1 3 0 R >> ${page.resources ?? ""} >> ${page.entries ?? ""} >>`,
    );
    objects.set(number + 1, streamOf(page.content));
  });
  let text = "%PDF-1.7\n";
  const places: string[] = [];
  objects.forEach((object, number) => {
    places.push(
      `${String(number)} 1\n${String(text.length).padStart(10, "0")} 00000 n \n`,
    );
    text += `${String(number)} 0 obj\n${object}\nendobj\n`;
  });
  const start = text.length;
  text += `xref\n0 1\n0000000000 65535 f \n${places.join("")}`;
  text += `trailer\n<< /Size ${String(firstPage + 2 * pages.length)} /Root 1 0 R ${parts.trailer ?? ""} >>\n`;
  text += `startxref\n${String(start)}\n%%EOF\n`;
  return Uint8Array.from(text, (letter) => letter.charCodeAt(0)).buffer;
}

/**
 * - Writes the drawing commands of some lines of text
 *
 * @param lines - the lines, in letters of ASCII with no parenthesis
 * @returns the commands
 * @example
 * Input: linesOf(["one", "two"])
 * Output: "BT /F1 14 Tf 72 760 Td 20 TL (one) Tj T* (two) Tj T* ET"
 */
export function linesOf(lines: readonly string[]): string {
  return `BT /F1 14 Tf 72 760 Td 20 TL ${lines.map((line) => `(${line}) Tj T*`).join(" ")} ET`;
}

//////////////////////////////////////////////////////////////////////
// MADE FILES
//////////////////////////////////////////////////////////////////////

/**
 * - Makes a report: each page names itself, and every tenth one holds the
 *   word "needle" and a word that a line end splits
 *
 * @param pageCount - how many pages
 * @returns the bytes of the file
 * @example
 * Input: reportPdf(30)
 * Output: a PDF of 30 pages with "needle" on the pages 10, 20, and 30
 */
export function reportPdf(pageCount: number): ArrayBuffer {
  return buildPdf(
    Array.from({ length: pageCount }, (_page, index) => {
      const number = index + 1;
      const lines = [
        `Report page ${String(number)}`,
        "The quick brown fox jumps over the lazy dog.",
        "Interest rates and exchange rates of the quarter.",
        ...(number % 10 === 0
          ? ["one needle and the inter-", "national law"]
          : []),
      ];
      return {
        content: `0.9 0.95 1 rg 72 200 451 300 re f 0 g ${linesOf(lines)}`,
      };
    }),
  );
}

/**
 * - Makes a scan: two pages with a picture each and no letter; the picture is
 *   a fax image, which only the decoder in plain JavaScript can read here
 *
 * @returns the bytes of the file
 * @example
 * Input: scanPdf()
 * Output: a PDF whose pages show a black square
 */
export function scanPdf(): ArrayBuffer {
  const side = 64;
  // Group 4 fax: a row like the white row above it is the single bit 1, and two end marks close the picture
  const bits = `${"1".repeat(side)}000000000001000000000001`;
  const picture = (bits.match(/.{1,8}/g) ?? [])
    .map((byte) => String.fromCharCode(Number.parseInt(byte.padEnd(8, "0"), 2)))
    .join("");
  const image = streamOf(
    picture,
    `/Type /XObject /Subtype /Image /Width ${String(side)} /Height ${String(side)} ` +
      "/BitsPerComponent 1 /ColorSpace /DeviceGray /Decode [1 0] /Filter /CCITTFaxDecode " +
      `/DecodeParms << /K -1 /Columns ${String(side)} /Rows ${String(side)} >>`,
  );
  const page = {
    content: "q 200 0 0 200 100 500 cm /Im0 Do Q",
    resources: "/XObject << /Im0 10 0 R >>",
  };
  return buildPdf([page, page], { objects: [image] });
}

/**
 * - Makes a file that asks for a password: its check values fit no empty one
 *
 * @returns the bytes of the file
 * @example
 * Input: lockedPdf()
 * Output: a PDF that PDF.js answers with a PasswordException
 */
export function lockedPdf(): ArrayBuffer {
  const check = "41".repeat(32);
  return buildPdf([{ content: linesOf(["secret"]) }], {
    trailer:
      `/Encrypt << /Filter /Standard /V 1 /R 2 /P -4 /O <${check}> /U <${check}> >> ` +
      `/ID [<${"42".repeat(16)}> <${"42".repeat(16)}>]`,
  });
}

/**
 * - Makes a damaged file: it begins like a PDF and goes on as noise
 *
 * @returns the bytes of the file
 * @example
 * Input: damagedPdf()
 * Output: 4 KB that hold no page
 */
export function damagedPdf(): ArrayBuffer {
  const text = `%PDF-1.7\n${"\u0007broken ".repeat(500)}`;
  return Uint8Array.from(text, (letter) => letter.charCodeAt(0)).buffer;
}

/**
 * - Makes a hostile file that tries each way out that a PDF is known to have:
 *   scripts at the opening, on a page, and in a form field; code hidden in
 *   the matrix of a font, as in CVE-2024-4367; a form that sends itself; a
 *   link; a program to start; a stream that lies on a server; a character map
 *   named by a path; a program for a color; and a page of absurd size
 * - Its first page still holds a line of text, so a test sees that it opened
 *
 * @param address - an address that nothing may ask for
 * @returns the bytes of the file
 * @example
 * Input: hostilePdf("http://localhost:1/")
 * Output: a PDF of 3 pages
 */
export function hostilePdf(address: string): ArrayBuffer {
  const call = `parent.postMessage\\('${HOSTILE_SIGNAL}','*'\\);top.postMessage\\('${HOSTILE_SIGNAL}','*'\\);fetch\\('${address}script'\\)`;
  const script = `<< /S /JavaScript /JS (${call}; app.launchURL\\('${address}launch'\\);) >>`;
  const matrix = `[1 2 3 4 5 (0\\); ${call}; //)]`;
  const objects = [
    // 10: a form field with a script for each of its events
    `<< /Type /Annot /Subtype /Widget /FT /Tx /T (name) /V (<img src=x onerror=${HOSTILE_SIGNAL}>) /Rect [72 600 300 620] /DA (/F1 12 Tf 0 g) /AA << /K ${script} /F ${script} /V ${script} /C ${script} /E ${script} /PO ${script} /PV ${script} >> /A ${script} >>`,
    // 11: a link, 12: a program, 13: a form that sends itself
    `<< /Type /Annot /Subtype /Link /Rect [0 0 595 842] /A << /S /URI /URI (javascript:${call}) >> >>`,
    `<< /Type /Annot /Subtype /Link /Rect [0 0 595 842] /A << /S /Launch /F (/bin/sh) /Win << /F (cmd.exe) >> >> >>`,
    `<< /Type /Annot /Subtype /Widget /FT /Btn /T (send) /Rect [72 560 300 580] /AA << /PV << /S /SubmitForm /F (${address}form) >> >> >>`,
    // 14: a font whose matrix holds code, 15 and 16: its description and its program
    `<< /Type /Font /Subtype /Type1 /BaseFont /Evil /FirstChar 65 /LastChar 66 /Widths [600 600] /FontMatrix ${matrix} /FontDescriptor 15 0 R >>`,
    `<< /Type /FontDescriptor /FontName /Evil /Flags 4 /FontBBox [0 0 1000 1000] /ItalicAngle 0 /Ascent 800 /Descent 0 /CapHeight 800 /StemV 80 /FontFile 16 0 R >>`,
    streamOf(
      `%!PS-AdobeFont-1.0: Evil\n/FontMatrix ${matrix} readonly def\n/Encoding StandardEncoding def\ncurrentfile eexec`,
      "/Length1 200 /Length2 0 /Length3 0",
    ),
    // 17: a font whose character map is a path
    `<< /Type /Font /Subtype /Type0 /BaseFont /Far /Encoding /..#2F..#2F..#2Fetc#2Fpasswd /DescendantFonts [<< /Type /Font /Subtype /CIDFontType2 /BaseFont /Far /CIDSystemInfo << /Registry (Adobe) /Ordering (Japan1) /Supplement 0 >> >>] >>`,
    // 18: a color that a small program makes, 19: a stream that lies on a server
    `[/Separation /Evil /DeviceRGB << /FunctionType 4 /Domain [0 1] /Range [0 1 0 1 0 1] /Length 24 >>]`,
    streamOf(
      "",
      `/F << /FS /URL /F (${address}stream) >> /FFilter [/FlateDecode]`,
    ),
    // 20: the form in XML, with a script and a picture of the web
    streamOf(
      `<xdp:xdp xmlns:xdp="http://ns.adobe.com/xdp/"><template><subform><script>${HOSTILE_SIGNAL}</script><draw><value><image href="${address}xfa.png"/></value></draw></subform></template></xdp:xdp>`,
    ),
  ];
  return buildPdf(
    [
      {
        content: `${linesOf(["Hostile but readable", `<script>${HOSTILE_SIGNAL}</script>`])} BT /F2 20 Tf 72 500 Td (AB) Tj ET BT /F3 20 Tf 72 450 Td <00410042> Tj ET /Cs1 cs 0.5 scn 72 300 50 50 re f`,
        resources:
          "/ColorSpace << /Cs1 18 0 R >> /Font << /F1 3 0 R /F2 14 0 R /F3 17 0 R >>",
        entries: `/Annots [10 0 R 11 0 R 12 0 R 13 0 R] /AA << /O ${script} /C ${script} >>`,
      },
      { content: linesOf(["Page of absurd size"]), size: [14_400_000, 1] },
      { content: "q 1e30 0 0 1e30 0 0 cm /None Do Q BT (no font) Tj ET" },
    ],
    {
      objects,
      catalog: `/OpenAction ${script} /AA << /WC ${script} >> /Names << /JavaScript << /Names [(run) ${script}] >> >> /AcroForm << /Fields [10 0 R 13 0 R] /XFA 20 0 R /NeedAppearances true >>`,
    },
  );
}
