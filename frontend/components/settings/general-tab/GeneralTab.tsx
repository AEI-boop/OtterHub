"use client";

import { useState, useEffect, useRef } from "react";
import { toast } from "sonner";
import {
  ShieldCheck,
  Eye,
  CloudSync,
  CloudUpload,
  Info,
  ShieldAlert,
  FolderOpen,
  Trash2,
  RefreshCw,
  Download,
  AlertCircle,
  Sparkles,
  Webhook,
  Loader2,
  KeyRound,
} from "lucide-react";
import { Button } from "@/components/ui/button";
import { Label } from "@/components/ui/label";
import { Switch } from "@/components/ui/switch";
import { Input } from "@/components/ui/input";
import {
  Card,
  CardContent,
  CardDescription,
  CardHeader,
  CardTitle,
} from "@/components/ui/card";
import { Separator } from "@/components/ui/separator";
import { Alert, AlertDescription, AlertTitle } from "@/components/ui/alert";
import { useGeneralSettingsStoreClient } from "@/stores/general-store";
import { cn } from "@/lib/utils";
import {
  loadDirectoryHandle,
  clearDirectoryHandleCache,
  pickDownloadDirectoryForFirstTime,
} from "@/lib/utils/file";
import { TagSelector } from "@/components/TagSelector";
import { SafeModeToggle } from "@/components/SafeModeToggle";
import { ImageLoadModeToggle } from "@/components/ImageLoadModeToggle";
import { ImageLoadMode, AiProvider, AiThinkingMode } from "@shared/types";
import { telegramWebhookApi } from "@/lib/api/telegram";
import {
  Select,
  SelectContent,
  SelectItem,
  SelectTrigger,
  SelectValue,
} from "@/components/ui/select";
import { aiSettingsApi } from "@/lib/api";

const SettingCard = ({ icon: Icon, iconColor, title, desc, children }: any) => (
  <Card className="border border-border/40 shadow-sm bg-muted/10 backdrop-blur-sm rounded-2xl overflow-hidden">
    <CardHeader>
      <div className="flex items-center gap-2">
        <Icon className={`h-4 w-4 ${iconColor}`} />
        <CardTitle className="text-base">{title}</CardTitle>
      </div>
      {desc && <CardDescription>{desc}</CardDescription>}
    </CardHeader>
    <CardContent className="grid gap-4">{children}</CardContent>
  </Card>
);

const SettingItem = ({ title, desc, children }: any) => (
  <div className="flex items-center justify-between">
    <div className="space-y-0.5">
      <Label className="text-sm font-medium">{title}</Label>
      {desc && <p className="text-[11px] text-muted-foreground">{desc}</p>}
    </div>
    {children}
  </div>
);

const HintBox = ({ icon: Icon = Info, variant = "default", children }: any) => {
  const styles = {
    default: "bg-muted/30 border-border/20 text-muted-foreground",
    warning:
      "bg-amber-500/10 border-amber-500/20 text-amber-600 dark:text-amber-400",
    info: "bg-blue-500/10 border-blue-500/20 text-blue-600 dark:text-blue-400",
  };
  return (
    <div
      className={cn(
        "flex items-start gap-1.5 p-1.5 rounded-lg border text-xs leading-relaxed",
        styles[variant as keyof typeof styles]
      )}
    >
      <Icon className="h-3.5 w-3.5 mt-0.5 shrink-0 opacity-80" />
      <div>{children}</div>
    </div>
  );
};

interface GeneralTabProps {
  onGeneralSettingsSnapshotReset?: () => void;
}

// --- 主组件 ---
export function GeneralTab({
  onGeneralSettingsSnapshotReset,
}: GeneralTabProps) {
  const store = useGeneralSettingsStoreClient();
  const telegramWebhookInfo = store?.telegramWebhookInfo ?? null;
  const setTelegramWebhookInfo = store?.setTelegramWebhookInfo;
  const [isSyncing, setIsSyncing] = useState(false);
  const [isUploading, setIsUploading] = useState(false);
  const [isCheckingTelegramWebhook, setIsCheckingTelegramWebhook] =
    useState(false);
  const [isSettingTelegramWebhook, setIsSettingTelegramWebhook] =
    useState(false);
  const [localThreshold, setLocalThreshold] = useState("5.0");
  const [currentDir, setCurrentDir] = useState<string | null>(null);
  const [isDirLoading, setIsDirLoading] = useState(false);
  const [supportsFsApi, setSupportsFsApi] = useState(false);
  const dataSaverThreshold = store?.dataSaverThreshold;

  // AI 图片分析接口配置
  const [aiProvider, setAiProvider] = useState<AiProvider>("workers-ai");
  const [aiUrl, setAiUrl] = useState("");
  const [aiModel, setAiModel] = useState("");
  const [aiThinkingMode, setAiThinkingMode] =
    useState<AiThinkingMode>("default");
  const [aiKey, setAiKey] = useState("");
  const [aiHasKey, setAiHasKey] = useState(false);
  const [aiSaving, setAiSaving] = useState(false);
  const [aiTesting, setAiTesting] = useState(false);

  useEffect(() => {
    let active = true;
    aiSettingsApi
      .get()
      .then((cfg) => {
        if (!active) return;
        setAiProvider(
          cfg.provider === "openai-compatible"
            ? "openai-compatible"
            : "workers-ai"
        );
        setAiUrl(cfg.apiUrl || "");
        setAiModel(cfg.model || "");
        setAiThinkingMode(cfg.thinkingMode || "default");
        setAiHasKey(Boolean(cfg.hasApiKey));
      })
      .catch(() => {
        // 未登录或读取失败时保持默认值
      });
    return () => {
      active = false;
    };
  }, []);

  const aiErrorText = (e: any) => {
    const raw = e?.message || "";
    try {
      const parsed = JSON.parse(raw);
      return parsed?.message || raw || "操作失败";
    } catch {
      return raw || "操作失败";
    }
  };

  const handleSaveAi = async () => {
    setAiSaving(true);
    try {
      const view = await aiSettingsApi.update({
        provider: aiProvider,
        apiUrl: aiUrl,
        model: aiModel,
        thinkingMode: aiThinkingMode,
        apiKey: aiKey || undefined,
      });
      setAiHasKey(Boolean(view.hasApiKey));
      setAiKey("");
      toast.success("AI 接口配置已保存");
    } catch (e: any) {
      toast.error(aiErrorText(e));
    } finally {
      setAiSaving(false);
    }
  };

  const handleTestAi = async () => {
    setAiTesting(true);
    try {
      const result = await aiSettingsApi.test({
        provider: aiProvider,
        apiUrl: aiUrl,
        model: aiModel,
        thinkingMode: aiThinkingMode,
        apiKey: aiKey || undefined,
      });
      toast.success(result?.message || "连接成功");
    } catch (e: any) {
      toast.error(aiErrorText(e));
    } finally {
      setAiTesting(false);
    }
  };

  const handleClearAiKey = async () => {
    setAiSaving(true);
    try {
      const view = await aiSettingsApi.update({
        provider: aiProvider,
        apiUrl: aiUrl,
        model: aiModel,
        thinkingMode: aiThinkingMode,
        clearApiKey: true,
      });
      setAiHasKey(Boolean(view.hasApiKey));
      toast.success("已清除 API Key");
    } catch (e: any) {
      toast.error(aiErrorText(e));
    } finally {
      setAiSaving(false);
    }
  };

  // 初始化 FsApi & 读取目录
  useEffect(() => {
    const isSupported =
      typeof window !== "undefined" && "showDirectoryPicker" in window;
    setSupportsFsApi(isSupported);
    if (isSupported) {
      loadDirectoryHandle()
        .then((handle) => setCurrentDir(handle?.name || null))
        .catch(() => setCurrentDir(null));
    }
  }, []);

  // 组件挂载时自动检查 Telegram Webhook 状态（如果尚未检查过）
  const hasCheckedWebhookRef = useRef(false);
  useEffect(() => {
    if (!store || telegramWebhookInfo !== null || hasCheckedWebhookRef.current)
      return;

    hasCheckedWebhookRef.current = true;
    const checkWebhook = async () => {
      setIsCheckingTelegramWebhook(true);
      try {
        const info = await telegramWebhookApi.getInfo();
        store.setTelegramWebhookInfo(info);
      } catch {
        // 静默失败，不打扰用户
      } finally {
        setIsCheckingTelegramWebhook(false);
      }
    };

    checkWebhook();
  }, [store, telegramWebhookInfo]);

  // 阈值防抖同步
  useEffect(() => {
    if (dataSaverThreshold !== undefined) {
      setLocalThreshold(dataSaverThreshold.toString());
    }
  }, [dataSaverThreshold]);
  useEffect(() => {
    if (!store) return;
    const threshold = parseFloat(localThreshold);
    if (
      isNaN(threshold) ||
      threshold < 0 ||
      threshold === store.dataSaverThreshold
    )
      return;
    const timer = setTimeout(() => store.setDataSaverThreshold(threshold), 500);
    return () => clearTimeout(timer);
  }, [
    localThreshold,
    store?.dataSaverThreshold,
    store?.setDataSaverThreshold,
    store,
  ]);

  // 异步操作工厂函数
  const withLoading =
    (
      action: () => Promise<any>,
      setLoader: (val: boolean) => void,
      successMsg?: string,
      errorMsg?: string
    ) =>
    async () => {
      setLoader(true);
      try {
        const res = await action();
        // if (successMsg) toast.success(successMsg);
        return res;
      } catch {
        if (errorMsg) toast.error(errorMsg);
      } finally {
        setLoader(false);
      }
    };

  const handleChangeDirectory = withLoading(
    async () => {
      const result = await pickDownloadDirectoryForFirstTime();
      if (result) {
        setCurrentDir(result.dirName);
        toast.success(`已切换到: ${result.dirName}`);
      }
    },
    setIsDirLoading,
    undefined,
    "更换失败"
  );

  const handleClearDirectory = withLoading(
    async () => {
      await clearDirectoryHandleCache();
      setCurrentDir(null);
    },
    setIsDirLoading,
    "已清除，下次下载需重新选择目录",
    "清除失败"
  );

  // 手动同步到云端，成功后更新快照避免退出时重复触发
  const handleManualSync = withLoading(
    async () => {
      if (!store) return;
      await store.syncSettings();
      // 成功后更新快照，避免退出时重复触发自动同步
      onGeneralSettingsSnapshotReset?.();
    },
    setIsUploading,
    "保存成功",
    "保存失败"
  );

  // 从云端恢复，成功后更新快照
  const handleFetchFromCloud = withLoading(
    async () => {
      if (!store) return;
      await store.fetchSettings();
      // 恢复成功后更新快照，避免退出时误触发同步
      onGeneralSettingsSnapshotReset?.();
    },
    setIsSyncing,
    "恢复成功",
    "恢复失败"
  );

  /**
   * 读取 Telegram webhook 当前绑定状态。
   */
  const handleCheckTelegramWebhook = withLoading(
    async () => {
      const info = await telegramWebhookApi.getInfo();
      setTelegramWebhookInfo?.(info);
      if (info.configured) {
        toast.success("Telegram Webhook 已绑定");
      } else {
        toast.warning("Telegram Webhook 尚未绑定");
      }
    },
    setIsCheckingTelegramWebhook,
    undefined,
    "检查失败"
  );

  /**
   * 让后端使用环境变量配置 Telegram webhook。
   */
  const handleSetupTelegramWebhook = withLoading(
    async () => {
      const result = await telegramWebhookApi.setup();
      setTelegramWebhookInfo?.({
        configured: true,
        url: result.webhookUrl,
      });
      toast.success("Telegram Webhook 已配置");
    },
    setIsSettingTelegramWebhook,
    undefined,
    "配置失败"
  );

  // SSR 安全处理 - 放在所有 hooks 之后
  if (!store) {
    return (
      <div className="flex flex-col h-full items-center justify-center text-muted-foreground">
        <div className="animate-pulse">加载设置中...</div>
      </div>
    );
  }

  return (
    <div className="flex flex-col h-full overflow-y-auto custom-scrollbar space-y-6 pr-2">
      {/* 头部区域 */}
      <div className="flex items-center justify-between px-1">
        <div>
          <h2 className="text-xl font-bold tracking-tight">常规设置</h2>
          <p className="text-sm text-muted-foreground">
            更改自动保存，可手动同步到云端
          </p>
        </div>
        <div className="flex gap-2">
          <Button
            variant="outline"
            size="sm"
            onClick={handleFetchFromCloud}
            disabled={isSyncing}
            className="rounded-xl h-9"
          >
            <CloudSync
              className={cn("h-4 w-4 mr-2", isSyncing && "animate-spin")}
            />
            从云端恢复
          </Button>
          <Button
            size="sm"
            onClick={handleManualSync}
            disabled={isUploading}
            className="rounded-xl h-9 shadow-sm"
          >
            <CloudUpload
              className={cn("h-4 w-4 mr-2", isUploading && "animate-spin")}
            />
            保存到云端
          </Button>
        </div>
      </div>

      <Separator className="opacity-50" />

      <div className="grid gap-6">
        {/* 1. 浏览设置 */}
        <SettingCard icon={Eye} iconColor="text-blue-500" title="浏览设置">
          <div className="flex flex-col space-y-4">
            {/* 安全模式 */}
            <SettingItem title="安全模式" desc="NSFW 敏感内容显示遮罩">
              <SafeModeToggle />
            </SettingItem>

            {/* 图片加载模式 */}
            <SettingItem title="图片加载模式">
              <ImageLoadModeToggle />
            </SettingItem>

            {/* 省流阈值 - 仅在省流模式显示 */}
            {store.imageLoadMode === ImageLoadMode.DataSaver && (
              <>
                <SettingItem title="省流模式阈值">
                  <div className="flex items-center gap-2">
                    <Input
                      type="number"
                      step="0.1"
                      min="0.1"
                      value={localThreshold}
                      onChange={(e) => setLocalThreshold(e.target.value)}
                      className="w-24 h-9 text-right font-mono text-xs rounded-lg bg-background/50"
                    />
                    MB
                  </div>
                </SettingItem>
                <HintBox>省流模式下，超过此大小的图片不加载预览。</HintBox>
              </>
            )}
          </div>
        </SettingCard>

        {/* 2. 上传设置 */}
        <SettingCard
          icon={ShieldCheck}
          iconColor="text-emerald-500"
          title="上传设置"
        >
          <div className="flex flex-col space-y-4">
            <SettingItem title="NSFW 内容检测" desc="上传前本地检测敏感内容">
              <Switch
                checked={store.nsfwDetection}
                onCheckedChange={store.setNsfwDetection}
              />
            </SettingItem>
            {!store.nsfwDetection && (
              <HintBox icon={ShieldAlert} variant="warning">
                关闭后上传更快，但敏感内容不会自动标记 NSFW。
              </HintBox>
            )}

            <SettingItem title="AI 智能分析" desc="上传后智能识别生成描述">
              <Switch
                checked={store.enableImageAnalysis}
                onCheckedChange={store.setEnableImageAnalysis}
              />
            </SettingItem>
            {!store.enableImageAnalysis && (
              <HintBox icon={Sparkles} variant="info">
                关闭后跳过 AI 分析，可节省一次 KV 写操作
              </HintBox>
            )}

            <SettingItem
              title="上传剥离 EXIF"
              desc="图片经浏览器重编码后上传，去除 GPS / 机型等元数据"
            >
              <Switch
                checked={store.stripExif}
                onCheckedChange={store.setStripExif}
              />
            </SettingItem>
            {store.stripExif && (
              <HintBox icon={ShieldAlert} variant="warning">
                开启后静态图会以重编码版本上传（体积通常更小，质量略降）；GIF
                动图会自动跳过重编码以保留动画。
              </HintBox>
            )}

            <SettingItem
              title="原图无损保存（Telegram）"
              desc="以文件形式存入 Telegram，避免平台二次压缩图片"
            >
              <Switch
                checked={store.preserveOriginalImage}
                onCheckedChange={store.setPreserveOriginalImage}
              />
            </SettingItem>
            {store.preserveOriginalImage && (
              <HintBox icon={Sparkles} variant="info">
                原图字节完整保留；建议同时开启「生成缩略图」以保持图库浏览流畅。
              </HintBox>
            )}

            <SettingItem
              title="生成缩略图"
              desc="上传时生成 320px WebP 缩略图，图库加载更快"
            >
              <Switch
                checked={store.generateThumb}
                onCheckedChange={store.setGenerateThumb}
              />
            </SettingItem>
            {store.generateThumb && !store.stripExif && (
              <HintBox icon={Sparkles} variant="info">
                仅生成缩略图不影响原图：图床存储的仍是原始文件。
              </HintBox>
            )}

            <SettingItem title="默认上传标签" desc="上传时自动添加的标签">
              <TagSelector
                tags={store.defaultUploadTags}
                onChange={store.setDefaultUploadTags}
                placeholder="选择默认标签..."
              />
            </SettingItem>

            <SettingItem
              title="TG 导入默认私有"
              desc="通过 Telegram 群组/频道同步的文件默认加上私有标签，需登录访问"
            >
              <Switch
                checked={store.tgImportPrivate}
                onCheckedChange={store.setTgImportPrivate}
              />
            </SettingItem>

            <div className="rounded-lg border border-border/20 bg-background/50 p-4">
              <div className="flex items-center justify-between gap-3">
                <div className="flex items-center gap-3 min-w-0">
                  <Webhook className="h-5 w-5 text-sky-500 shrink-0" />
                  <div className="min-w-0">
                    <p className="font-medium text-sm">Telegram 频道上传</p>
                    <p className="text-xs text-muted-foreground truncate">
                      {telegramWebhookInfo?.url ||
                        (telegramWebhookInfo?.reason === "missing-token"
                          ? "缺少 TG_BOT_TOKEN"
                          : "未检查")}
                    </p>
                  </div>
                </div>
                <div className="flex gap-2 shrink-0">
                  <Button
                    variant="outline"
                    size="sm"
                    onClick={handleCheckTelegramWebhook}
                    disabled={
                      isCheckingTelegramWebhook || isSettingTelegramWebhook
                    }
                    className="h-9"
                  >
                    <RefreshCw
                      className={cn(
                        "h-4 w-4 mr-2",
                        isCheckingTelegramWebhook && "animate-spin"
                      )}
                    />
                    检查状态
                  </Button>
                  <Button
                    size="sm"
                    onClick={handleSetupTelegramWebhook}
                    disabled={
                      isCheckingTelegramWebhook || isSettingTelegramWebhook
                    }
                    className="h-9"
                  >
                    <CloudUpload
                      className={cn(
                        "h-4 w-4 mr-2",
                        isSettingTelegramWebhook && "animate-pulse"
                      )}
                    />
                    配置 Webhook
                  </Button>
                </div>
              </div>
              {telegramWebhookInfo?.lastErrorMessage && (
                <p className="mt-3 text-xs text-destructive">
                  {telegramWebhookInfo.lastErrorMessage}
                </p>
              )}
              {telegramWebhookInfo?.recentEvents &&
                telegramWebhookInfo.recentEvents.length > 0 && (
                  <div className="mt-3 border-t border-border/20 pt-3 space-y-1.5">
                    <p className="text-xs font-medium text-muted-foreground">
                      最近同步记录
                    </p>
                    {telegramWebhookInfo.recentEvents
                      .slice(0, 5)
                      .map((ev, i) => {
                        const statusLabel: Record<string, string> = {
                          imported: "已收录",
                          duplicate: "重复跳过",
                          "too-large": "超 20MB 跳过",
                          unauthorized: "非白名单忽略",
                        };
                        return (
                          <div
                            key={`${ev.at}-${i}`}
                            className="flex items-center justify-between gap-2 text-xs text-muted-foreground"
                          >
                            <span className="truncate">
                              [{statusLabel[ev.status] || ev.status}]{" "}
                              {ev.fileName || ev.reason || ev.chatId || "-"}
                            </span>
                            <span className="shrink-0 opacity-70">
                              {new Date(ev.at).toLocaleString("zh-CN", {
                                month: "2-digit",
                                day: "2-digit",
                                hour: "2-digit",
                                minute: "2-digit",
                              })}
                            </span>
                          </div>
                        );
                      })}
                  </div>
                )}
            </div>
          </div>
        </SettingCard>

        {/* 3. AI 图片分析接口 */}
        <SettingCard
          icon={Sparkles}
          iconColor="text-fuchsia-500"
          title="AI 图片分析接口"
          desc="上传图片后生成描述；默认使用 Workers AI，也可配置 OpenAI 兼容接口"
        >
          <div className="flex flex-col space-y-3">
            <SettingItem title="接口提供方">
              <Select
                value={aiProvider}
                onValueChange={(value) => setAiProvider(value as AiProvider)}
              >
                <SelectTrigger className="w-56 h-9 text-xs rounded-lg bg-background/50">
                  <SelectValue placeholder="选择接口提供方" />
                </SelectTrigger>
                <SelectContent>
                  <SelectItem value="workers-ai">Workers AI（内置）</SelectItem>
                  <SelectItem value="openai-compatible">
                    OpenAI 兼容接口
                  </SelectItem>
                </SelectContent>
              </Select>
            </SettingItem>

            {aiProvider === "openai-compatible" && (
              <>
                <div className="grid gap-1.5">
                  <Label className="text-xs text-muted-foreground">
                    API 地址
                  </Label>
                  <Input
                    value={aiUrl}
                    onChange={(e) => setAiUrl(e.target.value)}
                    placeholder="https://api.openai.com/v1（或完整 /chat/completions 地址）"
                    className="h-9 text-xs rounded-lg bg-background/50"
                  />
                </div>
                <div className="grid gap-1.5">
                  <Label className="text-xs text-muted-foreground">
                    模型名称
                  </Label>
                  <Input
                    value={aiModel}
                    onChange={(e) => setAiModel(e.target.value)}
                    placeholder="例如 gpt-4o-mini"
                    className="h-9 text-xs rounded-lg bg-background/50"
                  />
                </div>
                <div className="grid gap-1.5">
                  <Label className="text-xs text-muted-foreground">
                    思考档位
                  </Label>
                  <Select
                    value={aiThinkingMode}
                    onValueChange={(value) =>
                      setAiThinkingMode(value as AiThinkingMode)
                    }
                  >
                    <SelectTrigger className="w-56 h-9 text-xs rounded-lg bg-background/50">
                      <SelectValue placeholder="选择思考档位" />
                    </SelectTrigger>
                    <SelectContent>
                      <SelectItem value="default">默认（不传参数）</SelectItem>
                      <SelectItem value="low">低推理</SelectItem>
                      <SelectItem value="off">关闭思考（兼容模式）</SelectItem>
                    </SelectContent>
                  </Select>
                  <p className="text-[11px] text-muted-foreground">
                    推理模型（如
                    deepseek-v4.1）关闭思考后更快；不同服务商字段名不同，
                    不支持时会自动去掉该参数重试。
                  </p>
                </div>
                <div className="grid gap-1.5">
                  <Label className="text-xs text-muted-foreground flex items-center gap-1.5">
                    <KeyRound className="h-3 w-3" />
                    API Key
                    {aiHasKey && (
                      <span className="text-emerald-600 dark:text-emerald-400">
                        （已保存）
                      </span>
                    )}
                  </Label>
                  <Input
                    type="password"
                    value={aiKey}
                    onChange={(e) => setAiKey(e.target.value)}
                    placeholder={aiHasKey ? "留空保持不变" : "sk-..."}
                    autoComplete="off"
                    className="h-9 text-xs rounded-lg bg-background/50"
                  />
                </div>
              </>
            )}

            <div className="flex flex-wrap items-center gap-2">
              <Button
                size="sm"
                onClick={handleSaveAi}
                disabled={aiSaving}
                className="h-9"
              >
                {aiSaving && <Loader2 className="mr-2 h-4 w-4 animate-spin" />}
                保存 AI 配置
              </Button>
              <Button
                size="sm"
                variant="outline"
                onClick={handleTestAi}
                disabled={aiTesting}
                className="h-9"
              >
                {aiTesting ? (
                  <Loader2 className="mr-2 h-4 w-4 animate-spin" />
                ) : (
                  <RefreshCw className="mr-2 h-4 w-4" />
                )}
                测试连接
              </Button>
              {aiHasKey && (
                <Button
                  size="sm"
                  variant="ghost"
                  onClick={handleClearAiKey}
                  disabled={aiSaving}
                  className="h-9 text-destructive"
                >
                  清除 API Key
                </Button>
              )}
            </div>

            <HintBox icon={Info} variant="info">
              密钥只保存在服务端 KV，接口不会回显明文；留空保存会保留已存密钥。
              API 地址仅允许公网 HTTPS 地址，兼容 OpenAI chat/completions 格式。
            </HintBox>
          </div>
        </SettingCard>

        {/* 4. 下载管理 */}
        {supportsFsApi ? (
          <SettingCard
            icon={Download}
            iconColor="text-orange-500"
            title="下载管理"
          >
            <div className="flex items-center justify-between p-4 rounded-lg bg-background/50 border border-border/20">
              <div className="flex items-center gap-3">
                <FolderOpen className="h-5 w-5 text-blue-500" />
                <div>
                  <p className="font-medium text-sm">大文件/批量下载目录</p>
                  <p className="text-xs text-muted-foreground">
                    {currentDir || "未设置"}
                  </p>
                </div>
              </div>
              <div className="flex gap-2">
                <Button
                  variant="outline"
                  size="sm"
                  onClick={handleChangeDirectory}
                  disabled={isDirLoading}
                  className="h-9"
                >
                  <RefreshCw
                    className={cn(
                      "h-4 w-4 mr-2",
                      isDirLoading && "animate-spin"
                    )}
                  />
                  更换目录
                </Button>
                {currentDir && (
                  <Button
                    variant="ghost"
                    size="sm"
                    onClick={handleClearDirectory}
                    className="h-9"
                    title="清除目录"
                  >
                    <Trash2 className="h-4 w-4" />
                  </Button>
                )}
              </div>
            </div>
            <HintBox>
              首次保存大文件或批量下载需选择目录。建议提前创建 OtterHub
              文件夹。目录授权失效时会重新提示。
            </HintBox>
          </SettingCard>
        ) : (
          <Alert className="border-yellow-500/50 bg-yellow-500/10">
            <AlertCircle className="h-4 w-4 text-yellow-600" />
            <AlertTitle className="text-yellow-800">
              自定义下载目录不可用
            </AlertTitle>
            <AlertDescription className="text-yellow-700">
              当前浏览器将使用默认下载方式。移动端批量下载需逐个打开/保存文件。
            </AlertDescription>
          </Alert>
        )}
      </div>
    </div>
  );
}
