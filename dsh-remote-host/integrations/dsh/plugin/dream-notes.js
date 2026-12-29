// Generated from dream-notes.ts by npm run build:plugin.
import { lstat, open, opendir } from 'node:fs/promises';
import { join } from 'node:path';
import { prose } from './dream-input.js';
// Only selected labels, never README prose, command strings, or arbitrary file names.
const manifests = {
    'package.json': 'JavaScript', 'tsconfig.json': 'TypeScript', 'pyproject.toml': 'Python', 'requirements.txt': 'Python',
    'Cargo.toml': 'Rust', 'go.mod': 'Go', 'pom.xml': 'Java', 'Package.swift': 'Swift', 'CMakeLists.txt': 'CMake',
};
const roles = {
    src: '源码', lib: '库', apps: '应用', packages: '软件包', services: '服务', modules: '模块', cmd: '命令',
    api: '接口', server: '服务端', client: '客户端', web: '网页', frontend: '前端', backend: '后端',
    docs: '文档', tests: '测试', test: '测试', scripts: '脚本', tools: '工具', examples: '示例',
};
// Do not follow links, recurse through the tree, or run project commands.
async function index(root) {
    const files = new Set(), dirs = new Set();
    for await (const entry of await opendir(root)) {
        if (entry.isFile())
            files.add(entry.name);
        if (entry.isDirectory())
            dirs.add(entry.name);
        if (files.size + dirs.size >= 512)
            break;
    }
    return { files, dirs };
}
async function preview(root, name) {
    const file = await open(join(root, name), 'r');
    try {
        const bytes = Buffer.alloc(32_768);
        const { bytesRead } = await file.read(bytes);
        return bytes.toString('utf8', 0, bytesRead);
    }
    finally {
        await file.close();
    }
}
const sensitive = /\bsk-|gh[pousr]_|github_pat_|xox[baprs]-|AKIA|eyJ|secret|credential|key|token|bearer|password|passphrase|cookie|密码|口令|密钥|令牌|私钥|凭证|验证码|助记词|\d{7}|[a-z0-9]{22}/i;
export async function projectNotes(root, token) {
    const { files, dirs } = await index(root);
    const safeName = (s) => typeof s === 'string' && /^[\p{L}][\p{L}0-9_-]{0,38}$/u.test(s) &&
        !s.includes(token) && !sensitive.test(s);
    const stack = new Set(), modules = [], rolesFound = new Set(), hints = [];
    const record = (entries) => {
        const kinds = Object.keys(manifests).filter(file => entries.has(file));
        for (const file of kinds)
            stack.add(manifests[file]);
        return kinds[0];
    };
    const manifest = record(files);
    let title = '', description = '';
    if (manifest === 'package.json') {
        try {
            const meta = JSON.parse(await preview(root, manifest));
            const name = typeof meta?.name === 'string' ? meta.name.replace(/^@[\w-]+\//, '') : '';
            if (safeName(name))
                title = name;
            if (typeof meta?.description === 'string')
                description = meta.description;
        }
        catch { /* malformed or oversized package metadata */ }
    }
    else if (manifest === 'pyproject.toml' || manifest === 'Cargo.toml') {
        const text = await preview(root, manifest);
        const name = /^name\s*=\s*["']([^"'\n]+)["']/m.exec(text)?.[1];
        if (safeName(name))
            title = name;
        description = /^description\s*=\s*["']([^"'\n]+)["']/m.exec(text)?.[1] ?? '';
    }
    if (files.has('README.md'))
        hints.push('使用说明：README.md');
    if (manifest)
        hints.push('构建配置：' + manifest);
    function entry(files, prefix = '') {
        const name = [...files].sort().find(n => /^(?:(?:main|index|app|server|cli|__main__)\.(?:[cm]?[jt]sx?|py|go|rs|swift)|index\.html)$/.test(n));
        if (!name)
            return;
        hints.push('入口线索：' + prefix + name);
        const ext = name.split('.').pop();
        stack.add({ py: 'Python', go: 'Go', rs: 'Rust', swift: 'Swift', html: 'HTML' }[ext]
            ?? (ext.includes('ts') ? 'TypeScript' : 'JavaScript'));
    }
    entry(files);
    for (const [name, role] of Object.entries(roles)) {
        if (!dirs.has(name))
            continue;
        rolesFound.add(role);
        hints.push(`${role}：${name}/`);
        if (name === 'src')
            entry((await index(join(root, name))).files, 'src/');
    }
    // Prefer explicit module containers and root subprojects with build metadata.
    let budget = 40;
    for (const parent of ['apps', 'packages', 'services', 'modules', '']) {
        if (parent && !dirs.has(parent))
            continue;
        const children = parent ? (await index(join(root, parent))).dirs : dirs;
        for (const name of [...children].sort()) {
            if (budget <= 0 || modules.length >= 10)
                break;
            if (!safeName(name) || /^(node_modules|vendor|build|dist|out|target|coverage|cache|venv)$/.test(name))
                continue;
            budget--;
            const relative = parent ? `${parent}/${name}` : name;
            const directory = join(root, relative);
            if (!(await lstat(directory)).isDirectory())
                continue;
            const kind = record((await index(directory)).files);
            if (!kind && !parent)
                continue;
            modules.push(name);
            hints.push(`模块：${relative}/${kind ?? ''}`);
        }
    }
    // A single short declarative sentence, never a URL, command, or file reference.
    description = description.trim().replace(/[.。]$/, '');
    if (!/^[\p{L}][\p{L}0-9 ,，、-]{1,159}$/u.test(description) || sensitive.test(description) ||
        prose(description, token) !== description)
        description = '';
    const overview = [title, description, stack.size && '技术栈：' + [...stack].join('、'),
        modules.length && '主要模块：' + modules.join('、'), rolesFound.size && '项目组成：' + [...rolesFound].join('、'),
    ].filter(Boolean).join('。');
    const navigation = hints.join('；');
    if ([overview, navigation].some(text => !text || text.includes(token) || Array.from(text).length > 1200))
        return;
    return { overview, navigation };
}
