# Q's exclusive

一个跑在自己手机上的英语精读助手。导入文章、点词查义、自动存词、自适应复习，全部数据留在本机。

> 一个自用的英语学习工具：读、查、背、练，不注册、不上传、不联网也能读书。

<p align="center">
  <a href="https://github.com/XIAOQ-cyber/qexclusive-reader/releases/latest">
    <img src="https://img.shields.io/badge/%E4%B8%8B%E8%BD%BD_APK-v1.0.0-2f8763?style=for-the-badge&logo=android&logoColor=white" alt="下载 APK" />
  </a>
  <a href="https://xiaoq-cyber.github.io/qexclusive-reader/">
    <img src="https://img.shields.io/badge/%E5%9C%A8%E7%BA%BF%E8%AF%95%E7%94%A8-Web-2a6bb0?style=for-the-badge&logo=pwa&logoColor=white" alt="在线试用" />
  </a>
</p>


---

## 功能

**阅读**
- 三种导入：粘贴文本 / 网页链接（自动抓正文）/ 文件（TXT、DOCX、PDF 文本层）
- 导入后可编辑正文，或用 AI 整理断行、去除页眉页码
- 三种阅读模式：原文、逐句对照、段后译文
- 点单词查音标释义，拖选句子查语法，整句/整段朗读

**词汇**
- 点词一键入库，含音标、释义、例句、原句上下文
- 按字母分组、按词性筛选（名词 811、动词 352…）
- 支持从整篇文章批量提取生词（自动去重、查释义）

**复习**
- 自适应间隔（SM-2）：忘了重来、模糊稍等、记得拉长、简单跳远
- 卡片背面显示词义、例句、原句；可自动朗读

**练习**
- 材料自带题目时，AI 拆题 → 卷面附在正文后 → 交卷 → 逐题回顾
- 阅读理解（四选一）与完形填空（编号空格）两套排版
- 完形填空**不需要 AI**：本地解析器直接拆出空号与选项
- 无题文章可让 AI 现出 5 道题
- 以词生文：AI 用给定单词写范文，可存进阅读

**其他**
- 手机 ↔ 平板同步（本机服务或 GitHub Gist 私密同步）
- 备份导出 / 导入
- 可安装成 PWA，全屏无地址栏，断网也能打开

---

## 安装包（APK）

从 [Releases](https://github.com/XIAOQ-cyber/qexclusive-reader/releases) 下载安装，或直接用[网页版](https://xiaoq-cyber.github.io/qexclusive-reader/)。

APK 是网页版套壳，主要差别：

| 功能 | APK / 网页版 | 本机服务版 |
|---|---|---|
| 阅读、点词查义、朗读 | ✅ | ✅ |
| 词汇、复习、完形填空 | ✅ | ✅ |
| AI 讲解 / 出题 / 写作 | ✅ 填自己的 Key | ✅ |
| GitHub Gist 同步 | ✅ | ✅ |
| 导入网页链接 / 文档 | ❌ | ✅ |
| 长句真人朗读 | ❌ | ✅ |

需要完整功能就按下面的「本地运行」跑本机服务。

---

## 技术栈

- 纯静态前端：原生 ES Modules + IndexedDB，无框架、无构建
- 本机 Node 服务：零依赖 HTTP 服务，负责静态托管、正文抽取、词典/翻译/语音代理
- Service Worker：network-first 缓存壳
- 可选本地语音：Piper + onnxruntime（离线神经语音）

```
public/            前端（PWA）
  index.html
  style.css
  js/
    app.js         路由、阅读、词汇、复习、练习、同步
    ai.js          DeepSeek 封装（拆题 / 讲解 / 写作 / 整理）
    cloze.js       完形填空本地解析
    sync.js        多设备合并规则
    srs.js         SM-2 间隔重复
    db.js          IndexedDB 封装
    speech.js      发音（单词 / 长句 / 回退）
    dict.js        词典兜底
server.mjs         本机服务
tts_server.py      可选：Piper 语音服务
```

---

## 本地运行

需要 Node 18+。

```bash
git clone <this-repo> && cd english-reader
node server.mjs
```

打开 `http://127.0.0.1:3000`。

可选：

```bash
npm install            # 仅用于 PDF/DOCX 导入（pdfjs-dist、adm-zip）
python3 tts_server.py  # 仅用于离线神经语音（需 piper-tts）
```

---

## 配置（都在 App 内「设置」里）

| 项 | 用途 | 是否必须 |
|---|---|---|
| DeepSeek API Key | 拆题、讲解、翻译、以词生文、整理正文 | 可选 |
| ElevenLabs Key | 更自然的长句朗读 | 可选 |
| GitHub Token | 不依赖本机服务的同步（Gist） | 可选 |

没有填也完全能用：查词、复习、完形填空、朗读（本地语音/系统 TTS）都不依赖 API。

---

## 数据与隐私

- 文章、单词、复习记录全部存在浏览器 IndexedDB 里
- 只有本地服务做代理时，文本才会发给你自己配置的 API
- 同步：默认写入你本机的服务；配置 GitHub Token 后写入你自己的**私有 Gist**
- 导出备份不含任何 API Key

---

## 说明

个人自用项目，按自己的学习习惯长出来的，不追求通用。欢迎拿去改成自己的版本。

---

## 许可

[MIT](LICENSE) © XIAOQ-cyber
