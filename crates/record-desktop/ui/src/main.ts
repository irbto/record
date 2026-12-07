// The interface of the record desktop program: a home screen, one screen for
// each of the three modes, a menu bar, the activity panel, and the dialogs.
// The parts are in `shell`; this is the entry point that loads and starts them.

import { start } from "./shell/start";
import { markFirstPaint, startupMark } from "./startup-trace";

startupMark("script");
markFirstPaint();
void start().then(() => startupMark("interactive"));
