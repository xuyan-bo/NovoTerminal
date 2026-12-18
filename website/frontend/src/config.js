// 官网对外链接与发布源配置。安装包不自建托管，下载一律指向代码托管平台的 Releases。
export const SITE = {
  version: '1.0.0',
  license: 'Apache-2.0',
  github: {
    owner: 'xuyan-bo',
    repo: 'NovoTerminal',
  },
  // Gitee 镜像与应用内更新同源：检查与下载都优先走 Gitee，GitHub 兜底。
  gitee: {
    owner: 'xu-san333',
    repo: 'novo-terminal',
    enabled: true,
  },
};

const githubBase = `https://github.com/${SITE.github.owner}/${SITE.github.repo}`;
const giteeBase = SITE.gitee.owner && SITE.gitee.repo
  ? `https://gitee.com/${SITE.gitee.owner}/${SITE.gitee.repo}`
  : '';

export const LINKS = {
  github: githubBase,
  githubIssues: `${githubBase}/issues`,
  githubReleases: `${githubBase}/releases`,
  githubDocs: `${githubBase}#readme`,
  license: `${githubBase}/blob/main/LICENSE`,
  gitee: giteeBase,
  giteeReleases: giteeBase ? `${giteeBase}/releases` : '',
};
