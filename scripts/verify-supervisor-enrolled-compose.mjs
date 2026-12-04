import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { randomUUID } from "node:crypto";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";

const exec = promisify(execFile);
const [image] = process.argv.slice(2);
if (!image) throw new Error("Pass the supervisor image to verify");

const project = `maister-stage-d-${randomUUID().slice(0, 12)}`;
const composeFile = fileURLToPath(
  new URL("../deploy/compose.enrolled-supervisor.yml", import.meta.url),
);
const compose = (...args) =>
  exec("docker", ["compose", "-p", project, "-f", composeFile, ...args], {
    env: { ...process.env, MAISTER_SUPERVISOR_IMAGE: image },
    timeout: 90_000,
  });
const node = "/usr/local/bin/node";
const identity = async () => {
  const { stdout } = await compose(
    "run",
    "--rm",
    "-T",
    "--entrypoint",
    node,
    "connector",
    "--eval",
    `
    require('node:http').get({socketPath:process.env.MAISTER_WORKLOAD_SOCKET,path:'/_workload/identity'},response=>{
      require('node:assert/strict').equal(response.statusCode,200);
      response.pipe(process.stdout);
    });
  `,
  );
  return JSON.parse(stdout);
};

try {
  await compose("up", "-d", "--wait", "--wait-timeout", "30", "workload");
  const before = await identity();
  assert.ok(before.storeId && before.hostKey && before.bootId);

  await compose(
    "run",
    "--rm",
    "-T",
    "connector",
    "--connector-cli",
    "set-slots",
    "2",
  );
  await compose(
    "exec",
    "-T",
    "--user",
    "1001:1001",
    "workload",
    node,
    "--eval",
    `
    const assert=require('node:assert/strict');
    const fs=require('node:fs');
    assert.equal(process.getuid(),1001);
    assert.equal(fs.existsSync('/var/lib/maister-connector/state.json'),false);
    const git=require('node:child_process').execFileSync('git',['--version'],{encoding:'utf8'});
    assert.match(git,/^git version /);
    require('node:http').get({socketPath:'/run/maister-supervisor/workload.sock',path:'/health'},()=>{
      throw new Error('Workload UID unexpectedly reached the connector-owned socket');
    }).on('error',error=>assert.equal(error.code,'EACCES'));
    require('node:net').connect({host:'127.0.0.1',port:7777},()=>{
      throw new Error('A direct supervisor listener was opened');
    }).on('error',error=>assert.equal(error.code,'ECONNREFUSED'));
  `,
  );
  const id = (await compose("ps", "-q", "workload")).stdout.trim();
  const { stdout: ports } = await exec("docker", [
    "inspect",
    "--format",
    "{{json .HostConfig.PortBindings}}",
    id,
  ]);
  assert.equal(Object.keys(JSON.parse(ports) ?? {}).length, 0);

  await assert.rejects(
    compose(
      "exec",
      "-T",
      "workload",
      "/opt/maister/runtime/maister-workload-bootstrap",
      "/run/maister-supervisor/workload.sock",
      "1000",
      "1001",
      "1001",
      node,
      "/opt/maister/supervisor/dist/main.js",
    ),
    { stderr: /workload socket is in use/u },
  );
  await compose("stop", "workload");
  const { stdout: exit } = await exec("docker", [
    "inspect",
    "--format",
    "{{.State.ExitCode}}",
    id,
  ]);
  assert.equal(exit.trim(), "0", "Workload must stop cleanly after SIGTERM");
  await compose("up", "-d", "--wait", "--wait-timeout", "30", "workload");
  const after = await identity();
  assert.equal(after.hostKey, before.hostKey);
  assert.equal(after.storeId, before.storeId);
  assert.notEqual(after.bootId, before.bootId);
  const { stdout: status } = await compose(
    "run",
    "--rm",
    "-T",
    "connector",
    "--connector-cli",
    "status",
  );
  assert.equal(JSON.parse(status).slots, 2);
  console.log(
    "Enrolled Compose qualification passed for Linux UID isolation, private IPC, no published port and persistent state across restart",
  );
} catch (error) {
  const { stdout, stderr } = await compose("logs", "--tail", "60", "workload");
  process.stderr.write(stdout + stderr);
  throw error;
} finally {
  await compose("down", "--volumes", "--remove-orphans");
}
