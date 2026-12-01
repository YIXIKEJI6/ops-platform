import { startExercise } from "./session.mjs";

const exercise = await startExercise(process.argv[2]);
process.once("SIGINT", exercise.stop);
process.once("SIGTERM", exercise.stop);
console.log("云巡内测 " + exercise.origin + "/#view=alerts&mode=demo");
process.exitCode = (await exercise.closed) ?? 0;
