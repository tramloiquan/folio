//////////////////////////////////////////////////////////////////////
// IMPORTS
//////////////////////////////////////////////////////////////////////

import type { IconName } from "./icon_paths";

//////////////////////////////////////////////////////////////////////
// TYPES
//////////////////////////////////////////////////////////////////////

/** The kind of an entry of the tree, which picks its icon and its color family. */
export type FileKind =
  | "folder"
  | "markdown"
  | "pdf"
  | "code"
  | "script"
  | "container"
  | "data"
  | "settings"
  | "secret"
  | "ignore"
  | "diff"
  | "notebook"
  | "image"
  | "other";

//////////////////////////////////////////////////////////////////////
// CONSTANTS
//////////////////////////////////////////////////////////////////////

/** The icon of each kind, and of an open folder. */
export const FILE_KIND_ICON_MAP: Readonly<
  Record<FileKind, IconName> & { readonly openFolder: IconName }
> = {
  folder: "folder",
  openFolder: "folder_open",
  markdown: "book_open_text",
  pdf: "file_text",
  code: "file_code",
  script: "file_terminal",
  container: "file_box",
  data: "file_cog",
  settings: "file_sliders",
  secret: "file_key",
  ignore: "file_minus",
  diff: "file_diff",
  notebook: "notebook_text",
  image: "file_image",
  other: "file",
};

/**
 * Each kind with a pattern of lower-case file names, tried in order, so a
 * name such as `Dockerfile.dev` or `.env.local` wins over its ending
 */
const KIND_RULE_LIST: readonly (readonly [
  Exclude<FileKind, "folder" | "other">,
  RegExp,
])[] = [
  ["markdown", /\.(?:md|markdown)$/],
  ["pdf", /\.pdf$/],
  [
    "container",
    /^(?:docker|container)file(?:\..+)?$|\.(?:docker|container)file$|^(?:docker-)?compose(?:\.[\w-]+)?\.ya?ml$|^\.dockerignore$/,
  ],
  ["secret", /^\.env(?:\..+)?$|\.env$/],
  ["ignore", /^\.[\w-]*ignore$|^\.gitattributes$/],
  [
    "script",
    /\.(?:sh|bash|zsh|ksh|mk|mak)$|^(?:gnu)?makefile$|^procfile$|^pkgbuild$|^\.(?:bash_aliases|bash_logout|bash_profile|bashrc|envrc|profile|zprofile|zshenv|zshrc)$/,
  ],
  ["diff", /\.(?:diff|patch)$/],
  ["notebook", /\.ipynb$/],
  ["image", /\.(?:svg|png|jpe?g|gif|webp|avif|bmp|ico|icns)$/],
  [
    "settings",
    /\.(?:ini|cfg|conf|properties|nginx)$|^\.(?:editorconfig|gitconfig|gitmodules|npmrc|flake8|pylintrc)$/,
  ],
  [
    "data",
    /\.(?:json|jsonc|jsonl|ndjson|webmanifest|ya?ml|toml|xml|plist|proto|lock)$|^\.(?:babelrc|prettierrc|eslintrc|clang-format|clang-tidy)$|^pipfile$/,
  ],
  [
    "code",
    /\.(?:py|pyi|pyw|ts|mts|cts|tsx|js|jsx|mjs|cjs|rs|c|h|cc|cpp|cxx|hh|hpp|hxx|ipp|cs|csx|swift|kt|kts|java|go|dart|rb|rake|gemspec|ru|php|phtml|lua|r|sql|tex|ltx|sty|cls|cmake|html|htm|css|scss|xsd|xsl|xslt|csproj|fsproj|xaml|storyboard|xib|resx|kml|gpx)$|^cmakelists\.txt$|^(?:brewfile|capfile|fastfile|gemfile|guardfile|podfile|rakefile|vagrantfile|\.rprofile)$/,
  ],
];

//////////////////////////////////////////////////////////////////////
// KIND OF FILE FUNCTION
//////////////////////////////////////////////////////////////////////

/**
 * - Tells the kind of a file from its name, blind to the case of its letters
 * - A folder is told by the caller, which knows it from the tree
 *
 * @param name - the name of the file, or its path
 * @returns the kind, `other` for a name of no known kind
 * @example
 * Input: kindOfFile("deploy/Dockerfile.prod")
 * Output: "container"
 */
export function kindOfFile(name: string): Exclude<FileKind, "folder"> {
  const lower = name.slice(name.lastIndexOf("/") + 1).toLowerCase();
  const rule = KIND_RULE_LIST.find(([, pattern]) => pattern.test(lower));
  return rule?.[0] ?? "other";
}
