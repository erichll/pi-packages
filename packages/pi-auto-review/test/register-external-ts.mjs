import { registerHooks } from "node:module";
import { load, resolve } from "./external-ts-loader.mjs";

registerHooks({ resolve, load });
