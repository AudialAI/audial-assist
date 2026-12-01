import * as pty from "node-pty";
import type { PtyFactory } from "./session";

export const nodePtyFactory: PtyFactory = (file, args, opts) => pty.spawn(file, args, opts);
