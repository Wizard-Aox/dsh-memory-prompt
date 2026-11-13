# dsh-memory-prompt

给每个工作区一套两层记忆：**常驻事实**进系统提示词，**经验库**按需加载。

两层的分工是刻意的：

```
<工作区>/.dsh/skills/memory/
├─ FACT.md     稳定偏好与工作模式   → 每轮常驻，低频修改
└─ SKILL.md    问题、排查、结论     → 通过 skill 机制按需加载
```

常驻的东西必须少而稳，否则每轮都在烧上下文；累积性的东西必须能被检索到，
但不能常驻。把两者分开，就不会互相污染。

## 安装

```bash
pnpm add file:<本仓库>
```

包声明了 `dsh.bundle.patch`，profile 会据此挂成 Loader 行 `memory-prompt`。
重启 DSH 生效。

## 配置

全部字段都有默认值，通常不需要写配置。需要时在 Loader 行上加：

```yaml
- id: memory-prompt
  name: dsh-memory-prompt
  config:
    path: '.dsh/skills/memory/FACT.md'       # 事实文件，相对工作目录
    skillPath: '.dsh/skills/memory/SKILL.md'  # 经验库文件
    sectionName: 'memory:facts'
    order: 650
    heading: '# 本工作区的项目事实（.dsh/skills/memory/FACT.md）'
    guideName: 'memory:guide'
    guideOrder: 640
    guide: ''        # 空串 = 不注入使用说明
    template: ''     # 空串 = 不自动创建 FACT.md
    skillTemplate: ''# 空串 = 不自动创建 SKILL.md
    watch: true      # 文件变化后热更新段落
```

`guide` / `template` / `skillTemplate` 留空时用 `content/` 下的随包文案。

## 内容在 `content/`

```
content/
├─ guide.md      注入系统提示词的「记忆使用说明」
├─ FACT.md       新工作区的初始事实文件
└─ SKILL.md      新工作区的初始经验库
```

这三段是**随包发布的文案**，改内容只动这里的 Markdown，不用碰 `index.js`。

工作区首次使用时，插件把 `FACT.md` / `SKILL.md` 的内容写到工作区对应路径——
只在文件不存在时写，**不会覆盖已有记忆**。

## 机制

段落注册在 **profile 平面**，所有 agent 都会继承。但段落的 `text` 回调拿得到
装配时的 agent，所以文件是**按各自会话的工作目录**解析的——一个实例服务所有工作区。

段落用 `interpolate: false` 注册：记忆正文是散文，出现一个 `{{name}}` 不应该
把整个系统提示词炸掉。

## 限制

- 只做注入与创建，**不提供写入工具**。写记忆靠模型用普通的文件工具完成。
- 经验库的可见性依赖 `skill` 装载器工具。关掉它，整个技能目录都不再发布。
- 文案在插件加载时读入，改 `content/` 后需要重启 DSH。
