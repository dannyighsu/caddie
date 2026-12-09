import { mkdtempSync } from "fs";
import { join } from "path";
import { tmpdir } from "os";

// The runner writes git's *global* config — a credential helper and the
// session's commit identity — which is right in a container and an overwrite of
// the developer's own ~/.gitconfig anywhere else. Point every test at a
// throwaway one.
process.env.GIT_CONFIG_GLOBAL = join(mkdtempSync(join(tmpdir(), "caddie-gitconfig-")), "gitconfig");
