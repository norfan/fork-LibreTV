import type { NextConfig } from 'next';
import fs from 'node:fs';
import path from 'node:path';

/** 版本号以 package.json 为单一来源，构建时注入 process.env.APP_VERSION（/api/status 使用） */
function readAppVersion(): string {
  try {
    const pkg = JSON.parse(fs.readFileSync(path.join(process.cwd(), 'package.json'), 'utf8')) as {
      version?: string;
    };
    return pkg.version || '0.0.0';
  } catch {
    return '0.0.0';
  }
}

const nextConfig: NextConfig = {
  // standalone 输出仅供 Docker 镜像构建使用（DOCKER_BUILD=1）；
  // 本地 next start 在 standalone 模式下不受支持，故按环境切换
  output: process.env.DOCKER_BUILD === '1' ? 'standalone' : process.env.ANDROID_BUILD === '1' ? 'export' : undefined,
  reactStrictMode: true,
  env: { APP_VERSION: readAppVersion() },
  // 采集站/豆瓣等上游地址在运行时由用户配置，构建期无法枚举，关闭图片优化改用 <img>
  images: { unoptimized: true },
  // ssrf.ts / xmltv.ts 中仅服务端使用的 node:dns/promises 与 node:zlib
  // 已改为动态 import(/* webpackIgnore: true */) 按需加载，客户端 bundle
  // 不再静态引入这些 Node 内置模块（Android WebView 曾因此运行时报
  // "Cannot find module 'node:dns/promises'" 崩溃），无需 IgnorePlugin/alias/fallback。
};

export default nextConfig;
