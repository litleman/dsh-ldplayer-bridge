#!/usr/bin/env node
/**
 * 给 Via 用户脚本生成不可变构建标识。
 *
 * 版本号（0.7.0）不能标识字节：同一个版本号下我们发过多个构建，出问题时
 * 无法判断手机里跑的是哪一个。所以构建标识里带一段源码短哈希。
 *
 * 自指问题：build 字符串本身写在源码里，直接算哈希会随自己变化。做法是把
 * build 字面量先替换成固定占位符 PLACEHOLDER，对规范化（UTF-8 + LF）后的
 * 全文算 sha256，取前 8 位，再写回 "<时间戳>+08-<sha8>"。
 *
 * 用法：
 *   node scripts/set-build.js            # 生成并写回
 *   node scripts/set-build.js --check    # 只校验当前 build 是否与源码一致
 */
import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import { fileURLToPath } from 'node:url';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const TARGET = path.join(HERE, '..', 'via', 'DSH-GPT-Bridge.user.js');
const PLACEHOLDER = '__DSH_BUILD_PLACEHOLDER__';
const RE = /const SCRIPT_BUILD = "([^"]*)";/;

function normalize(text) {
  return text.replace(/\r\n/g, '\n');
}

function sha8Of(placeholderText) {
  return crypto.createHash('sha256').update(placeholderText, 'utf8').digest('hex').slice(0, 8);
}

function stamp() {
  const pad = (n) => String(n).padStart(2, '0');
  // 固定 +08（本机时区与脚本使用场景一致），避免换时区就变值。
  const utc8 = new Date(Date.now() + 8 * 3600 * 1000);
  return `${utc8.getUTCFullYear()}-${pad(utc8.getUTCMonth() + 1)}-${pad(utc8.getUTCDate())}` +
    `T${pad(utc8.getUTCHours())}:${pad(utc8.getUTCMinutes())}+08`;
}

function main() {
  const checkOnly = process.argv.includes('--check');
  const text = normalize(fs.readFileSync(TARGET, 'utf8'));

  const declarations = text.match(new RegExp(RE.source, 'g')) || [];
  if (declarations.length !== 1) {
    console.error(`构建标识声明必须唯一，实际 ${declarations.length} 处：${TARGET}`);
    process.exit(2);
  }

  const withPlaceholder = text.replace(RE, `const SCRIPT_BUILD = "${PLACEHOLDER}";`);
  const sha8 = sha8Of(withPlaceholder);
  const currentBuild = (text.match(RE) || [])[1] || '';

  if (checkOnly) {
    const ok = currentBuild.endsWith('-' + sha8);
    console.log(JSON.stringify({ file: TARGET, build: currentBuild, expected_sha8: sha8, ok }, null, 2));
    process.exit(ok ? 0 : 1);
  }

  if (currentBuild.endsWith('-' + sha8)) {
    console.log(JSON.stringify({ file: TARGET, build: currentBuild, changed: false, sha8 }, null, 2));
    return;
  }

  const next = withPlaceholder.replace(
    `const SCRIPT_BUILD = "${PLACEHOLDER}";`,
    `const SCRIPT_BUILD = "${stamp()}-${sha8}";`
  );
  fs.writeFileSync(TARGET, next, 'utf8');

  // 写回后再算一遍：把新 build 换回占位符，sha8 必须仍是同一个值。
  const verifyText = normalize(fs.readFileSync(TARGET, 'utf8'));
  const verifyBuild = (verifyText.match(RE) || [])[1] || null;
  const verifySha8 = sha8Of(verifyText.replace(RE, `const SCRIPT_BUILD = "${PLACEHOLDER}";`));
  const ok = Boolean(verifyBuild) && verifySha8 === sha8;
  console.log(JSON.stringify({
    file: TARGET,
    build: verifyBuild,
    sha8,
    verified: ok,
    sha256: crypto.createHash('sha256').update(fs.readFileSync(TARGET)).digest('hex')
  }, null, 2));
  if (!ok) process.exit(1);
}

main();
