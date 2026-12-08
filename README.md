# 世界历史时间地图

面向高中学生的交互式历史地图，可用于自习、事件查阅和课堂演示。目前收录公元 **208–280 年**的三国专题，覆盖赤壁之战至西晋灭吴。其他时期将在世界时间轴上逐步补充。

[打开在线地图](https://uuovo.xyz/history-map/)

https://uuovo.xyz/history-map/

## 本地预览

用以下命令克隆项目并启动预览。Python 自带的 HTTP 服务即可运行现有页面，预览无需 API 密钥。

```sh
git clone https://github.com/baiyingawa/history-time-map.git
cd history-time-map
python -m http.server 8000 --bind 127.0.0.1 --directory 历史地图源码
```

浏览器打开 [本地预览](http://127.0.0.1:8000/)。

## 目录结构

| 路径 | 内容 |
| --- | --- |
| [历史地图源码/](历史地图源码/) | 页面结构、样式、交互、动效和构建脚本 |
| [历史地图源码/data/catalog.json](历史地图源码/data/catalog.json) | 指定页面载入的专题 |
| [历史地图源码/data/three-kingdoms/](历史地图源码/data/three-kingdoms/) | 三国分期、事件史料、讲解、地图、配图及署名 |
| [素材/](素材/) | 地图重建用的原始疆域快照、自然底图和教学素材 |

## 内容维护

补充事件、史料、配图或专题时，按[内容维护指南](历史时间地图内容维护指南.md)编辑专题数据。指南说明各文件的字段、史料检索和讲解生成流程，以及内容校验步骤。

```sh
python -B 历史地图源码/build.py --check
python -B 历史地图源码/build.py
```

第一条命令校验事件引用、图片和地图配置。第二条命令导出静态站点到 `发布/history-map/`。重建疆域几何的步骤见维护指南。

## 数据来源与许可

- 疆域快照来自江山时序的历史疆域数据，沿用 GPL-3.0。专题保留了上游版本、处理说明和原始许可文件。[地图来源配置](历史地图源码/data/three-kingdoms/map/map-build.json) · [疆域数据许可](历史地图源码/data/three-kingdoms/map/LICENSE)
- 陆地、海岸线和河流采用 Natural Earth 1:50m 公共领域数据，作为现代自然地理参照。[Natural Earth 使用条款](https://www.naturalearthdata.com/about/terms-of-use/)
- 史料链接、图片出处、作者和许可随各事件记录提供。[三国历史地图资料与素材](三国历史地图资料与素材.md) · [配图清单](历史地图源码/data/three-kingdoms/illustrations.json)
