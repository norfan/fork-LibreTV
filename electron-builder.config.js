/**
 * electron-builder 配置。
 * - win.nsis + win.dir：nsis 产出安装包（方案 B），dir 产出可直接运行的 win-unpacked 目录（方案 A）；
 *   服务内置在应用内，由主进程在同进程拉起，无需单独启动服务
 * - asar: false：避免 Next 服务运行时读写 .next/cache 被 asar 只读限制
 * - files：仅打包 dist/electron（已含 standalone 服务 + node_modules + 内置源配置）
 */
module.exports = {
  appId: 'com.libretv.desktop',
  productName: 'LibreTV',
  copyright: 'Copyright © 2026 LibreTV · AGPL-3.0-or-later',
  artifactName: 'LibreTV-${version}-setup.${ext}',
  directories: {
    output: 'release',
    buildResources: 'build',
  },
  files: ['dist/electron/**/*'],
  asar: false,
  nodeGypRebuild: false,
  // 离线环境：跳过 electron 二进制 SHA256 校验文件（SHASUMS256.txt）的联网拉取（GitHub 不可达会卡 10 分钟超时）。
  // 本地已缓存的 electron 二进制（node_modules/electron/dist 与 ~/.cache/electron）直接用于打包。
  electronDownload: {
    isVerifyChecksum: false,
  },
  win: {
    // dir：产出可直接运行的 win-unpacked 目录（方案 A，启动快、无需每次解压）
    // nsis：产出安装包 setup.exe（方案 B，一次安装、开始菜单/桌面快捷方式）
    target: ['nsis', 'dir'],
    signtoolOptions: {
      // 离线环境：用空函数接管 Windows 签名，避免 electron-builder 联网下载 winCodeSign
      // （GitHub 不可达会返回 502）。产出的 exe 不带数字签名，双击仍可运行。
      sign: async () => {},
    },
  },
  mac: {
    target: 'dmg',
  },
  linux: {
    target: 'AppImage',
  },
};
