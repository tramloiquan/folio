//////////////////////////////////////////////////////////////////////
// CONSTANTS
//////////////////////////////////////////////////////////////////////

/**
 * - The loader of each character map and typeface file that a PDF may rely on
 *   without carrying it
 * - Each file is a script of its own with its bytes as text, because the
 *   policy of the frame allows scripts of Folio and no request
 */
const DATA_LOADERS = import.meta.glob<string>(
  [
    "../../node_modules/pdfjs-dist/cmaps/*.bcmap",
    "../../node_modules/pdfjs-dist/standard_fonts/*.{pfb,ttf}",
  ],
  { query: "?inline", import: "default" },
);

/** The loaders by file name alone, which is all that PDF.js asks with. */
const LOADER_BY_NAME = new Map(
  Object.entries(DATA_LOADERS).map(([path, load]) => [
    path.slice(path.lastIndexOf("/") + 1),
    load,
  ]),
);

//////////////////////////////////////////////////////////////////////
// TYPES
//////////////////////////////////////////////////////////////////////

/** What PDF.js asks for: the kind of the file, and its name, which a PDF can choose. */
interface DataRequest {
  readonly kind: string;
  readonly filename: string;
}

//////////////////////////////////////////////////////////////////////
// READ PDF DATA FUNCTIONS
//////////////////////////////////////////////////////////////////////

/**
 * - Gives the bytes of a character map or a typeface that ships with PDF.js
 * - The name can come from the PDF, so only a name of the list is loaded
 *
 * @param filename - the name of the file
 * @returns its bytes
 * @throws an `Error` when the name is not in the list
 * @example
 * Input: await readPdfData("LiberationSans-Regular.ttf")
 * Output: a Uint8Array of the typeface
 */
export async function readPdfData(
  filename: string,
): Promise<Uint8Array<ArrayBuffer>> {
  const load = LOADER_BY_NAME.get(filename);
  if (load === undefined) {
    throw new Error("the PDF asks for a file that Folio does not have");
  }
  const address = await load();
  const letters = atob(address.slice(address.indexOf(",") + 1));
  return Uint8Array.from(letters, (letter) => letter.charCodeAt(0));
}

//////////////////////////////////////////////////////////////////////
// PDF DATA FACTORY CLASS
//////////////////////////////////////////////////////////////////////

/** Answers PDF.js when it asks for a file, in place of the class that sends requests. */
export class PdfDataFactory {
  /**
   * - Gives the bytes of a file that PDF.js asks for
   *
   * @param request - the kind and the name of the file
   * @returns its bytes
   * @throws an `Error` when Folio has no such file
   * @example
   * Input: await factory.fetch({ kind: "cMapUrl", filename: "UniJIS-UTF16-H.bcmap" })
   * Output: a Uint8Array of the character map
   */
  fetch(request: DataRequest): Promise<Uint8Array<ArrayBuffer>> {
    return readPdfData(request.filename);
  }
}
