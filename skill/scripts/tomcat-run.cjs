/**
 * 便携启动/停止 Tomcat（不安装、不改 PATH、不动系统环境变量）。
 *
 * 用途：实验报告需要"Tomcat 运行效果""项目运行结果"的真实截图，
 * 所以真跑一个 Tomcat 出来截图，而不是画一张假图。
 *
 * 用法：
 *   node tools/tomcat-run.cjs start <CATALINA_HOME> <JAVA_HOME>
 *   node tools/tomcat-run.cjs stop  <CATALINA_HOME>
 */

const fs = require('node:fs');
const path = require('node:path');
const http = require('node:http');
const { spawn } = require('node:child_process');

const PID_FILE = 'tomcat-run.pid';
const PORT = Number(process.env.TOMCAT_PORT || 8080);

function waitReady(timeoutMs = 60000) {
  const start = Date.now();
  return new Promise((resolve) => {
    const tick = () => {
      const req = http.get({ host: '127.0.0.1', port: PORT, path: '/', timeout: 2000 }, (res) => {
        res.resume();
        resolve({ ok: true, status: res.statusCode, waitedMs: Date.now() - start });
      });
      req.on('error', () => {
        if (Date.now() - start > timeoutMs) resolve({ ok: false, waitedMs: Date.now() - start });
        else setTimeout(tick, 1000);
      });
      req.on('timeout', () => req.destroy());
    };
    tick();
  });
}

function start(catalinaHome, javaHome) {
  const java = path.join(javaHome, 'bin', process.platform === 'win32' ? 'java.exe' : 'java');
  if (!fs.existsSync(java)) throw new Error(`找不到 java: ${java}`);
  if (!fs.existsSync(path.join(catalinaHome, 'bin', 'bootstrap.jar'))) {
    throw new Error(`不像 CATALINA_HOME: ${catalinaHome}`);
  }

  const sep = process.platform === 'win32' ? ';' : ':';
  const args = [
    `-Dcatalina.home=${catalinaHome}`,
    `-Dcatalina.base=${catalinaHome}`,
    `-Djava.io.tmpdir=${path.join(catalinaHome, 'temp')}`,
    `-Djava.util.logging.manager=org.apache.juli.ClassLoaderLogManager`,
    `-Djava.util.logging.config.file=${path.join(catalinaHome, 'conf', 'logging.properties')}`,
    '-classpath',
    [path.join(catalinaHome, 'bin', 'bootstrap.jar'), path.join(catalinaHome, 'bin', 'tomcat-juli.jar')].join(sep),
    'org.apache.catalina.startup.Bootstrap',
    'start',
  ];

  const out = fs.openSync(path.join(catalinaHome, 'logs', 'portable-run.log'), 'a');
  const child = spawn(java, args, {
    cwd: catalinaHome,
    detached: true,
    stdio: ['ignore', out, out],
    env: { ...process.env, JAVA_HOME: javaHome, CATALINA_HOME: catalinaHome, CATALINA_BASE: catalinaHome },
  });
  child.unref();
  fs.writeFileSync(path.join(catalinaHome, PID_FILE), String(child.pid), 'utf8');
  return child.pid;
}

async function main() {
  const [cmd, catalinaHome, javaHome] = process.argv.slice(2);
  if (!cmd || !catalinaHome) throw new Error('用法: node tools/tomcat-run.cjs start|stop <CATALINA_HOME> [JAVA_HOME]');

  if (cmd === 'start') {
    const pid = start(catalinaHome, javaHome || process.env.JAVA_HOME || 'D:\\jdk\\jdk-26');
    process.stdout.write(`已启动 Tomcat，pid=${pid}，等待端口 ${PORT} 就绪…\n`);
    const ready = await waitReady();
    process.stdout.write(`${JSON.stringify({ ...ready, pid, url: `http://localhost:${PORT}/` })}\n`);
    if (!ready.ok) {
      process.stderr.write('未就绪，请查看 logs/portable-run.log\n');
      process.exitCode = 1;
    }
    return;
  }

  if (cmd === 'stop') {
    const pidFile = path.join(catalinaHome, PID_FILE);
    if (!fs.existsSync(pidFile)) {
      process.stdout.write('没有找到 pid 文件，可能未由本脚本启动\n');
      return;
    }
    const pid = Number(fs.readFileSync(pidFile, 'utf8').trim());
    try {
      process.kill(pid);
      process.stdout.write(`已发送停止信号给 pid=${pid}\n`);
    } catch (e) {
      process.stdout.write(`停止失败（可能已退出）: ${e.message}\n`);
    }
    fs.rmSync(pidFile, { force: true });
  }
}

main().catch((e) => {
  process.stderr.write(`ERROR: ${e.message}\n`);
  process.exitCode = 1;
});
