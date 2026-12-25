// Fine itself, but a file it imports isn't.
import { flow } from "../../../runtime/qa.mjs";
import { rows } from "./files/broken-helper.mjs";
export default flow("Broken helper", async () => console.log(rows));
