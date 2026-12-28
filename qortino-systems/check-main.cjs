// Asks the branch's own check whether Qortino can run here, in a real
// Electron, with the model process Hub starts:
//   <electron> check-main.cjs <path-to-app.asar>
const { app } = require('electron');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const data = fs.mkdtempSync(path.join(os.tmpdir(), 'qortino check ü '));
app.setPath('userData', data);
app.whenReady().then(async () => {
  let failed = 0;
  try {
    const { checkComputer } = require(
      path.join(
        path.resolve(process.argv.at(-1)),
        'build/src/qortino-llm-check.js'
      )
    );
    const result = await checkComputer();
    process.stdout.write(`@@${JSON.stringify(result)}\n`);
  } catch (error) {
    failed = 1;
    process.stdout.write(`@@${JSON.stringify({ error: String(error) })}\n`);
  }
  app.exit(failed);
});
