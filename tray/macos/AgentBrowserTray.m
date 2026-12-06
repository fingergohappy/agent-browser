#import <Cocoa/Cocoa.h>
#import <sys/socket.h>
#import <sys/un.h>
#import <unistd.h>

typedef NS_ENUM(NSInteger, ABOverallState) {
    ABOverallStateStopped = 0,
    ABOverallStateRunning = 1,
    ABOverallStateError = 2,
};

@interface ABConfig : NSObject
@property (nonatomic, copy) NSString *cdpHost;
@property (nonatomic, assign) NSInteger cdpPort;
@property (nonatomic, copy) NSString *cdpURL;
@property (nonatomic, copy) NSString *socketPath;
@property (nonatomic, copy) NSString *cliPath;
@property (nonatomic, copy) NSString *logDir;
+ (instancetype)load;
@end

@implementation ABConfig

+ (instancetype)load {
    ABConfig *cfg = [ABConfig new];
    NSString *home = NSHomeDirectory();
    NSDictionary<NSString *, NSString *> *env = NSProcessInfo.processInfo.environment;
    NSString *configDir = env[@"AGENT_BROWSER_CONFIG_DIR"].length > 0
        ? env[@"AGENT_BROWSER_CONFIG_DIR"]
        : [home stringByAppendingPathComponent:@".config/agent-browser"];
    NSString *configFile = [configDir stringByAppendingPathComponent:@"config.json"];

    NSDictionary *json = @{};
    NSData *data = [NSData dataWithContentsOfFile:configFile];
    if (data.length > 0) {
        id parsed = [NSJSONSerialization JSONObjectWithData:data options:0 error:nil];
        if ([parsed isKindOfClass:[NSDictionary class]]) {
            json = parsed;
        }
    }

    NSString *host = env[@"AGENT_BROWSER_CDP_HOST"];
    if (host.length == 0 && [json[@"cdpHost"] isKindOfClass:[NSString class]]) {
        host = json[@"cdpHost"];
    }
    host = [host stringByTrimmingCharactersInSet:[NSCharacterSet whitespaceAndNewlineCharacterSet]];
    cfg.cdpHost = host.length > 0 ? host : @"127.0.0.1";

    NSInteger port = 9222;
    if (env[@"AGENT_BROWSER_CDP_PORT"].length > 0) {
        NSInteger p = [env[@"AGENT_BROWSER_CDP_PORT"] integerValue];
        if (p >= 1 && p <= 65535) port = p;
    } else if ([json[@"cdpPort"] respondsToSelector:@selector(integerValue)]) {
        NSInteger p = [json[@"cdpPort"] integerValue];
        if (p >= 1 && p <= 65535) port = p;
    }
    cfg.cdpPort = port;

    NSString *rawURL = env[@"AGENT_BROWSER_CDP_URL"];
    if (rawURL.length == 0 && [json[@"cdpUrl"] isKindOfClass:[NSString class]]) {
        rawURL = json[@"cdpUrl"];
    }
    if (rawURL.length == 0) {
        rawURL = [NSString stringWithFormat:@"http://%@:%ld", cfg.cdpHost, (long)cfg.cdpPort];
    }
    while ([rawURL hasSuffix:@"/"]) {
        rawURL = [rawURL substringToIndex:rawURL.length - 1];
    }
    cfg.cdpURL = rawURL;

    NSString *runDir = env[@"XDG_RUNTIME_DIR"];
    if (runDir.length == 0) {
        NSString *homeRun = [home stringByAppendingPathComponent:@".cache/agent-browser/run"];
        NSString *candSock = [homeRun stringByAppendingPathComponent:@"daemon.sock"];
        if (strlen(candSock.UTF8String) < 96) {
            runDir = homeRun;
        } else {
            runDir = [NSString stringWithFormat:@"/tmp/ab-%u", getuid()];
        }
    }

    NSString *sock = env[@"AGENT_BROWSER_SOCKET"];
    if (sock.length == 0 && [json[@"socketPath"] isKindOfClass:[NSString class]]) {
        sock = json[@"socketPath"];
    }
    cfg.socketPath = sock.length > 0 ? sock : [runDir stringByAppendingPathComponent:@"daemon.sock"];
    cfg.cliPath = [home stringByAppendingPathComponent:@".local/bin/agent-browser"];
    cfg.logDir = [home stringByAppendingPathComponent:@"Library/Logs/agent-browser"];
    return cfg;
}

@end

@interface ABLaunchdStatus : NSObject
@property (nonatomic, assign) BOOL loaded;
@property (nonatomic, assign) BOOL running;
@property (nonatomic, assign) BOOL hasLastExitCode;
@property (nonatomic, assign) NSInteger lastExitCode;
@end
@implementation ABLaunchdStatus @end

@interface ABDaemonHealth : NSObject
@property (nonatomic, assign) BOOL ok;
@property (nonatomic, assign) NSInteger pid;
@property (nonatomic, assign) BOOL connected;
@property (nonatomic, assign) NSInteger tabsCount;
@property (nonatomic, assign) NSInteger sessionsCount;
@property (nonatomic, assign) BOOL viewerEnabled;
@property (nonatomic, copy, nullable) NSString *viewerURL;
@property (nonatomic, assign) BOOL rpcEnabled;
@property (nonatomic, copy, nullable) NSString *rpcURL;
@property (nonatomic, assign) NSInteger rpcRequestsCount;
@property (nonatomic, assign) NSInteger rpcRecentClientsCount;
@end
@implementation ABDaemonHealth @end

@interface ABSnapshot : NSObject
@property (nonatomic, strong) ABConfig *config;
@property (nonatomic, assign) BOOL chromeCDPReady;
@property (nonatomic, copy, nullable) NSString *browserName;
@property (nonatomic, assign) BOOL hasCDPTabs;
@property (nonatomic, assign) NSInteger cdpTabsCount;
@property (nonatomic, strong) ABLaunchdStatus *chromeJob;
@property (nonatomic, strong) ABLaunchdStatus *daemonJob;
@property (nonatomic, strong, nullable) ABDaemonHealth *daemonHealth;
@property (nonatomic, assign) NSInteger sshTunnelCount;
- (ABOverallState)overallState;
@end

@implementation ABSnapshot

- (ABOverallState)overallState {
    BOOL daemonHealthy = (self.daemonHealth != nil && self.daemonHealth.ok && self.daemonHealth.connected);
    if (self.chromeCDPReady && daemonHealthy) {
        return ABOverallStateRunning;
    }
    BOOL chromeFailed = self.chromeJob.loaded && !self.chromeJob.running &&
                        self.chromeJob.hasLastExitCode && self.chromeJob.lastExitCode != 0;
    BOOL daemonFailed = self.daemonJob.loaded && !self.daemonJob.running &&
                        self.daemonJob.hasLastExitCode && self.daemonJob.lastExitCode != 0;
    BOOL partial = (self.chromeCDPReady != daemonHealthy);
    if (partial || chromeFailed || daemonFailed || (self.daemonHealth != nil && !self.daemonHealth.connected)) {
        return ABOverallStateError;
    }
    return ABOverallStateStopped;
}

@end

// MARK: - Probes

static NSString *ABRunCommand(NSString *execPath, NSArray<NSString *> *args, double timeoutSec, int *outStatus) {
    NSTask *task = [NSTask new];
    task.executableURL = [NSURL fileURLWithPath:execPath];
    task.arguments = args;
    NSPipe *pipe = [NSPipe pipe];
    task.standardOutput = pipe;
    task.standardError = [NSFileHandle fileHandleWithNullDevice];

    NSError *err = nil;
    if (![task launchAndReturnError:&err]) {
        if (outStatus) *outStatus = -1;
        return @"";
    }

    __block NSData *outData = nil;
    dispatch_group_t grp = dispatch_group_create();
    dispatch_group_enter(grp);
    dispatch_async(dispatch_get_global_queue(QOS_CLASS_UTILITY, 0), ^{
        outData = [pipe.fileHandleForReading readDataToEndOfFile];
        dispatch_group_leave(grp);
    });

    dispatch_semaphore_t sem = dispatch_semaphore_create(0);
    task.terminationHandler = ^(__unused NSTask *t) {
        dispatch_semaphore_signal(sem);
    };
    dispatch_time_t limit = dispatch_time(DISPATCH_TIME_NOW, (int64_t)(timeoutSec * NSEC_PER_SEC));
    if (dispatch_semaphore_wait(sem, limit) != 0) {
        [task terminate];
        if (outStatus) *outStatus = -1;
        return @"";
    }

    dispatch_group_wait(grp, dispatch_time(DISPATCH_TIME_NOW, (int64_t)(0.5 * NSEC_PER_SEC)));
    if (outStatus) *outStatus = task.terminationStatus;
    if (outData.length == 0) return @"";
    return [[NSString alloc] initWithData:outData encoding:NSUTF8StringEncoding] ?: @"";
}

static ABLaunchdStatus *ABProbeLaunchd(NSString *label) {
    ABLaunchdStatus *st = [ABLaunchdStatus new];
    NSString *target = [NSString stringWithFormat:@"gui/%u/%@", getuid(), label];
    int code = -1;
    NSString *out = ABRunCommand(@"/bin/launchctl", @[@"print", target], 1.5, &code);
    if (code != 0) return st;

    st.loaded = YES;
    NSArray<NSString *> *lines = [out componentsSeparatedByString:@"\n"];
    for (NSString *line in lines) {
        NSString *t = [line stringByTrimmingCharactersInSet:[NSCharacterSet whitespaceCharacterSet]];
        if ([t hasPrefix:@"state = "] && [t containsString:@"running"]) {
            st.running = YES;
        } else if ([t hasPrefix:@"pid = "]) {
            NSInteger pid = [[t substringFromIndex:6] integerValue];
            if (pid > 0) st.running = YES;
        } else if ([t hasPrefix:@"last exit code = "]) {
            NSString *val = [t substringFromIndex:17];
            if (val.length > 0 && isdigit([val characterAtIndex:0])) {
                st.hasLastExitCode = YES;
                st.lastExitCode = [val integerValue];
            }
        }
    }
    return st;
}

static id ABFetchJSONSync(NSString *urlString, double timeoutSec) {
    NSURL *url = [NSURL URLWithString:urlString];
    if (!url) return nil;

    NSURLSessionConfiguration *cfg = [NSURLSessionConfiguration ephemeralSessionConfiguration];
    cfg.timeoutIntervalForRequest = timeoutSec;
    cfg.timeoutIntervalForResource = timeoutSec;
    NSURLSession *session = [NSURLSession sessionWithConfiguration:cfg];

    __block id result = nil;
    dispatch_semaphore_t sem = dispatch_semaphore_create(0);
    NSURLSessionDataTask *task = [session dataTaskWithURL:url
                                        completionHandler:^(NSData *data, NSURLResponse *resp, NSError *error) {
        if (!error && [resp isKindOfClass:[NSHTTPURLResponse class]]) {
            NSInteger status = ((NSHTTPURLResponse *)resp).statusCode;
            if (status >= 200 && status < 300 && data.length > 0) {
                result = [NSJSONSerialization JSONObjectWithData:data options:0 error:nil];
            }
        }
        dispatch_semaphore_signal(sem);
    }];
    [task resume];
    dispatch_semaphore_wait(sem, dispatch_time(DISPATCH_TIME_NOW, (int64_t)((timeoutSec + 0.3) * NSEC_PER_SEC)));
    [session invalidateAndCancel];
    return result;
}

static ABDaemonHealth *ABProbeDaemonHealth(NSString *socketPath) {
    if (![[NSFileManager defaultManager] fileExistsAtPath:socketPath]) return nil;

    int fd = socket(AF_UNIX, SOCK_STREAM, 0);
    if (fd < 0) return nil;

    struct timeval tv;
    tv.tv_sec = 0;
    tv.tv_usec = 700000;
    setsockopt(fd, SOL_SOCKET, SO_RCVTIMEO, &tv, sizeof(tv));
    setsockopt(fd, SOL_SOCKET, SO_SNDTIMEO, &tv, sizeof(tv));

    struct sockaddr_un addr;
    memset(&addr, 0, sizeof(addr));
    addr.sun_family = AF_UNIX;
    const char *cpath = socketPath.UTF8String;
    if (!cpath || strlen(cpath) >= sizeof(addr.sun_path)) {
        close(fd);
        return nil;
    }
    strncpy(addr.sun_path, cpath, sizeof(addr.sun_path) - 1);

    if (connect(fd, (struct sockaddr *)&addr, sizeof(addr)) != 0) {
        close(fd);
        return nil;
    }

    const char *req = "GET /health HTTP/1.1\r\nHost: localhost\r\nConnection: close\r\n\r\n";
    send(fd, req, strlen(req), 0);

    NSMutableData *buf = [NSMutableData data];
    uint8_t chunk[4096];
    ssize_t n;
    while ((n = recv(fd, chunk, sizeof(chunk), 0)) > 0) {
        [buf appendBytes:chunk length:(NSUInteger)n];
    }
    close(fd);

    NSString *raw = [[NSString alloc] initWithData:buf encoding:NSUTF8StringEncoding];
    if (!raw) return nil;
    NSRange sep = [raw rangeOfString:@"\r\n\r\n"];
    if (sep.location == NSNotFound) return nil;
    NSString *body = [raw substringFromIndex:sep.location + sep.length];
    NSData *bodyData = [body dataUsingEncoding:NSUTF8StringEncoding];
    if (!bodyData) return nil;

    id parsed = [NSJSONSerialization JSONObjectWithData:bodyData options:0 error:nil];
    if (![parsed isKindOfClass:[NSDictionary class]]) return nil;
    NSDictionary *obj = (NSDictionary *)parsed;
    if (![obj[@"ok"] boolValue]) return nil;

    ABDaemonHealth *h = [ABDaemonHealth new];
    h.ok = YES;
    h.pid = [obj[@"pid"] integerValue];
    h.connected = [obj[@"connected"] boolValue];
    h.tabsCount = [obj[@"tabsCount"] integerValue];
    h.sessionsCount = [obj[@"sessionsCount"] integerValue];

    if ([obj[@"viewer"] isKindOfClass:[NSDictionary class]]) {
        NSDictionary *v = obj[@"viewer"];
        h.viewerEnabled = [v[@"enabled"] boolValue];
        if ([v[@"urls"] isKindOfClass:[NSArray class]]) {
            NSArray *urls = v[@"urls"];
            NSString *preferred = nil;
            for (id item in urls) {
                if ([item isKindOfClass:[NSString class]]) {
                    if (![(NSString *)item containsString:@"127.0.0.1"]) {
                        preferred = item;
                        break;
                    }
                    if (!preferred) preferred = item;
                }
            }
            h.viewerURL = preferred;
        }
    }

    if ([obj[@"rpc"] isKindOfClass:[NSDictionary class]]) {
        NSDictionary *r = obj[@"rpc"];
        h.rpcEnabled = [r[@"enabled"] boolValue];
        h.rpcRequestsCount = [r[@"requestsCount"] integerValue];
        h.rpcRecentClientsCount = [r[@"recentClientsCount"] integerValue];
        if ([r[@"urls"] isKindOfClass:[NSArray class]]) {
            NSArray *urls = r[@"urls"];
            NSString *preferred = nil;
            for (id item in urls) {
                if ([item isKindOfClass:[NSString class]]) {
                    if (![(NSString *)item containsString:@"127.0.0.1"]) {
                        preferred = item;
                        break;
                    }
                    if (!preferred) preferred = item;
                }
            }
            h.rpcURL = preferred;
        }
    }
    return h;
}

static NSInteger ABCountSshTunnels(NSInteger cdpPort) {
    // When Linux connects over `ssh -L 127.0.0.1:9222:127.0.0.1:<cdpPort> mbp`,
    // macOS `sshd` / `sshd-session` holds an ESTABLISHED TCP socket to 127.0.0.1:<cdpPort>.
    int code = -1;
    NSString *portArg = [NSString stringWithFormat:@"-iTCP:%ld", (long)cdpPort];
    NSString *out = ABRunCommand(@"/usr/sbin/lsof", @[@"-nP", portArg, @"-sTCP:ESTABLISHED"], 1.5, &code);
    if (code != 0 || out.length == 0) return 0;

    NSInteger count = 0;
    NSArray<NSString *> *lines = [out componentsSeparatedByString:@"\n"];
    for (NSUInteger i = 1; i < lines.count; i++) {
        NSString *t = [lines[i] stringByTrimmingCharactersInSet:[NSCharacterSet whitespaceCharacterSet]];
        if ([t hasPrefix:@"sshd"]) {
            count++;
        }
    }
    return count;
}

static ABSnapshot *ABCollectSnapshot(void) {
    ABSnapshot *snap = [ABSnapshot new];
    snap.config = [ABConfig load];
    snap.chromeJob = ABProbeLaunchd(@"com.agent-browser.chrome");
    snap.daemonJob = ABProbeLaunchd(@"com.agent-browser.daemon");

    NSString *verURL = [snap.config.cdpURL stringByAppendingString:@"/json/version"];
    id ver = ABFetchJSONSync(verURL, 0.9);
    if ([ver isKindOfClass:[NSDictionary class]]) {
        snap.chromeCDPReady = YES;
        if ([ver[@"Browser"] isKindOfClass:[NSString class]]) {
            snap.browserName = ver[@"Browser"];
        }
        NSString *listURL = [snap.config.cdpURL stringByAppendingString:@"/json/list"];
        id list = ABFetchJSONSync(listURL, 0.9);
        if ([list isKindOfClass:[NSArray class]]) {
            NSInteger pages = 0;
            for (id item in (NSArray *)list) {
                if ([item isKindOfClass:[NSDictionary class]] &&
                    [item[@"type"] isEqualToString:@"page"]) {
                    pages++;
                }
            }
            snap.hasCDPTabs = YES;
            snap.cdpTabsCount = pages;
        }
    }

    snap.daemonHealth = ABProbeDaemonHealth(snap.config.socketPath);
    if (snap.chromeCDPReady) {
        snap.sshTunnelCount = ABCountSshTunnels(snap.config.cdpPort);
    }
    return snap;
}

// MARK: - Status Icon Rendering

static NSImage *ABMakeStatusIcon(ABOverallState state) {
    NSSize size = NSMakeSize(18, 18);
    NSImage *img = [NSImage imageWithSize:size
                                  flipped:NO
                           drawingHandler:^BOOL(__unused NSRect dstRect) {
        NSColor *stroke = (state == ABOverallStateStopped)
            ? [[NSColor labelColor] colorWithAlphaComponent:0.55]
            : [NSColor labelColor];
        [stroke setStroke];

        NSBezierPath *box = [NSBezierPath bezierPathWithRoundedRect:NSMakeRect(1.5, 3.0, 13.0, 11.5)
                                                            xRadius:2.5
                                                            yRadius:2.5];
        box.lineWidth = 1.4;
        [box stroke];

        NSBezierPath *bar = [NSBezierPath bezierPath];
        [bar moveToPoint:NSMakePoint(1.5, 11.2)];
        [bar lineToPoint:NSMakePoint(14.5, 11.2)];
        bar.lineWidth = 1.2;
        [bar stroke];

        NSRect dotRect = NSMakeRect(11.0, 1.0, 6.0, 6.0);
        NSBezierPath *ring = [NSBezierPath bezierPathWithOvalInRect:NSInsetRect(dotRect, -0.9, -0.9)];
        [[[NSColor windowBackgroundColor] colorWithAlphaComponent:0.85] setFill];
        [ring fill];

        NSBezierPath *dot = [NSBezierPath bezierPathWithOvalInRect:dotRect];
        switch (state) {
            case ABOverallStateRunning:
                [[NSColor systemGreenColor] setFill];
                break;
            case ABOverallStateError:
                [[NSColor systemRedColor] setFill];
                break;
            case ABOverallStateStopped:
                [[NSColor secondaryLabelColor] setFill];
                break;
        }
        [dot fill];
        return YES;
    }];
    img.template = NO;
    return img;
}

// MARK: - App Delegate

@interface ABTrayAppDelegate : NSObject <NSApplicationDelegate, NSMenuDelegate>
@property (nonatomic, strong) NSStatusItem *statusItem;
@property (nonatomic, strong) NSMenu *menu;
@property (nonatomic, strong) NSMenuItem *itemHeader;
@property (nonatomic, strong) NSMenuItem *itemChrome;
@property (nonatomic, strong) NSMenuItem *itemDaemon;
@property (nonatomic, strong) NSMenuItem *itemCounts;
@property (nonatomic, strong) NSMenuItem *itemTunnel;
@property (nonatomic, strong) NSMenuItem *itemStart;
@property (nonatomic, strong) NSMenuItem *itemStop;
@property (nonatomic, strong) NSMenuItem *itemRestart;
@property (nonatomic, strong) NSMenuItem *itemRestartDaemon;
@property (nonatomic, strong) NSMenuItem *itemChromeOnly;
@property (nonatomic, strong) NSMenuItem *itemOpenViewer;
@property (nonatomic, strong) NSMenuItem *itemOpenLogs;
@property (nonatomic, strong) NSMenuItem *itemRefresh;
@property (nonatomic, strong) dispatch_queue_t pollQueue;
@property (nonatomic, strong) dispatch_queue_t actionQueue;
@property (nonatomic, strong) NSTimer *timer;
@property (nonatomic, assign) BOOL busy;
@property (nonatomic, strong, nullable) ABSnapshot *latestSnapshot;
@end

@implementation ABTrayAppDelegate

- (NSMenuItem *)makeActionItem:(NSString *)title action:(SEL)sel {
    NSMenuItem *item = [[NSMenuItem alloc] initWithTitle:title action:sel keyEquivalent:@""];
    item.target = self;
    return item;
}

- (void)applicationDidFinishLaunching:(__unused NSNotification *)notification {
    self.pollQueue = dispatch_queue_create("com.agent-browser.tray.poll", DISPATCH_QUEUE_SERIAL);
    self.actionQueue = dispatch_queue_create("com.agent-browser.tray.action", DISPATCH_QUEUE_SERIAL);

    self.statusItem = [[NSStatusBar systemStatusBar] statusItemWithLength:NSSquareStatusItemLength];
    self.statusItem.button.image = ABMakeStatusIcon(ABOverallStateStopped);
    self.statusItem.button.toolTip = @"Agent Browser";

    self.menu = [NSMenu new];
    self.menu.autoenablesItems = NO;
    self.menu.delegate = self;

    self.itemHeader = [[NSMenuItem alloc] initWithTitle:@"○ 检查状态中..." action:nil keyEquivalent:@""];
    self.itemChrome = [[NSMenuItem alloc] initWithTitle:@"Chrome: -" action:nil keyEquivalent:@""];
    self.itemDaemon = [[NSMenuItem alloc] initWithTitle:@"Daemon: -" action:nil keyEquivalent:@""];
    self.itemCounts = [[NSMenuItem alloc] initWithTitle:@"标签页: -  |  活跃会话: -" action:nil keyEquivalent:@""];
    self.itemTunnel = [[NSMenuItem alloc] initWithTitle:@"远程访问: -" action:nil keyEquivalent:@""];

    for (NSMenuItem *it in @[self.itemHeader, self.itemChrome, self.itemDaemon, self.itemCounts, self.itemTunnel]) {
        it.enabled = NO;
        [self.menu addItem:it];
    }

    [self.menu addItem:[NSMenuItem separatorItem]];

    self.itemStart = [self makeActionItem:@"启动服务 (Chrome + Daemon)" action:@selector(onStart:)];
    self.itemStop = [self makeActionItem:@"停止服务" action:@selector(onStop:)];
    self.itemRestart = [self makeActionItem:@"重启服务" action:@selector(onRestart:)];
    self.itemRestartDaemon = [self makeActionItem:@"重启 Daemon (保留登录态)" action:@selector(onRestartDaemon:)];
    self.itemChromeOnly = [self makeActionItem:@"仅启动 Chrome (手动登录)" action:@selector(onChromeOnly:)];

    for (NSMenuItem *it in @[self.itemStart, self.itemStop, self.itemRestart, self.itemRestartDaemon, self.itemChromeOnly]) {
        [self.menu addItem:it];
    }

    [self.menu addItem:[NSMenuItem separatorItem]];

    self.itemOpenViewer = [self makeActionItem:@"打开远程查看器" action:@selector(onOpenViewer:)];
    self.itemOpenViewer.hidden = YES;
    self.itemOpenLogs = [self makeActionItem:@"打开日志目录" action:@selector(onOpenLogs:)];
    self.itemRefresh = [self makeActionItem:@"刷新状态" action:@selector(onRefresh:)];

    [self.menu addItem:self.itemOpenViewer];
    [self.menu addItem:self.itemOpenLogs];
    [self.menu addItem:self.itemRefresh];

    [self.menu addItem:[NSMenuItem separatorItem]];
    [self.menu addItem:[self makeActionItem:@"退出托盘" action:@selector(onQuit:)]];

    self.statusItem.menu = self.menu;

    [self refreshNow];
    __weak typeof(self) weakSelf = self;
    self.timer = [NSTimer scheduledTimerWithTimeInterval:4.0 repeats:YES block:^(__unused NSTimer *t) {
        [weakSelf refreshNow];
    }];
    [[NSRunLoop mainRunLoop] addTimer:self.timer forMode:NSRunLoopCommonModes];
}

- (void)menuWillOpen:(__unused NSMenu *)menu {
    [self refreshNow];
}

- (void)refreshNow {
    __weak typeof(self) weakSelf = self;
    dispatch_async(self.pollQueue, ^{
        ABSnapshot *snap = ABCollectSnapshot();
        dispatch_async(dispatch_get_main_queue(), ^{
            [weakSelf applySnapshot:snap];
        });
    });
}

- (void)applySnapshot:(ABSnapshot *)snap {
    self.latestSnapshot = snap;
    ABOverallState state = [snap overallState];
    self.statusItem.button.image = ABMakeStatusIcon(state);

    NSString *tabsText = @"-";
    if (snap.hasCDPTabs) {
        tabsText = [NSString stringWithFormat:@"%ld", (long)snap.cdpTabsCount];
    } else if (snap.daemonHealth) {
        tabsText = [NSString stringWithFormat:@"%ld", (long)snap.daemonHealth.tabsCount];
    }
    NSString *sessText = snap.daemonHealth
        ? [NSString stringWithFormat:@"%ld", (long)snap.daemonHealth.sessionsCount]
        : @"-";

    switch (state) {
        case ABOverallStateRunning:
            self.itemHeader.title = @"● 运行中";
            break;
        case ABOverallStateStopped:
            self.itemHeader.title = @"○ 已停止";
            break;
        case ABOverallStateError:
            if (snap.chromeCDPReady && !(snap.daemonHealth && snap.daemonHealth.connected)) {
                self.itemHeader.title = @"▲ 异常 (仅 Chrome 运行，Daemon 未连上)";
            } else if (!snap.chromeCDPReady && snap.daemonJob.running) {
                self.itemHeader.title = @"▲ 异常 (Chrome CDP 未就绪)";
            } else {
                self.itemHeader.title = @"▲ 异常 (请查看日志)";
            }
            break;
    }

    if (snap.chromeCDPReady) {
        self.itemChrome.title = [NSString stringWithFormat:@"Chrome: 运行中 (127.0.0.1:%ld)", (long)snap.config.cdpPort];
    } else if (snap.chromeJob.running) {
        self.itemChrome.title = [NSString stringWithFormat:@"Chrome: 启动中 (127.0.0.1:%ld)", (long)snap.config.cdpPort];
    } else if (snap.chromeJob.loaded && snap.chromeJob.hasLastExitCode && snap.chromeJob.lastExitCode != 0) {
        self.itemChrome.title = [NSString stringWithFormat:@"Chrome: 异常退出 (code %ld)", (long)snap.chromeJob.lastExitCode];
    } else {
        self.itemChrome.title = @"Chrome: 已停止";
    }

    if (snap.daemonHealth && snap.daemonHealth.connected) {
        self.itemDaemon.title = snap.daemonHealth.pid > 0
            ? [NSString stringWithFormat:@"Daemon: 运行中 (PID %ld)", (long)snap.daemonHealth.pid]
            : @"Daemon: 运行中";
    } else if (snap.daemonJob.running) {
        self.itemDaemon.title = @"Daemon: 连接中...";
    } else if (snap.daemonJob.loaded && snap.daemonJob.hasLastExitCode && snap.daemonJob.lastExitCode != 0) {
        self.itemDaemon.title = [NSString stringWithFormat:@"Daemon: 异常退出 (code %ld)", (long)snap.daemonJob.lastExitCode];
    } else {
        self.itemDaemon.title = @"Daemon: 已停止";
    }

    self.itemCounts.title = [NSString stringWithFormat:@"标签页: %@  |  活跃会话: %@", tabsText, sessText];

    NSString *remoteShort = @"";
    if (snap.daemonHealth && snap.daemonHealth.rpcEnabled && snap.daemonHealth.rpcURL.length > 0) {
        NSString *displayAddr = snap.daemonHealth.rpcURL;
        if ([displayAddr hasPrefix:@"http://"]) {
            displayAddr = [displayAddr substringFromIndex:7];
        } else if ([displayAddr hasPrefix:@"https://"]) {
            displayAddr = [displayAddr substringFromIndex:8];
        }
        if (snap.daemonHealth.rpcRecentClientsCount > 0) {
            self.itemTunnel.title = [NSString stringWithFormat:@"远程 HTTP RPC: ● %@ (%ld 活跃)",
                                     displayAddr, (long)snap.daemonHealth.rpcRecentClientsCount];
        } else {
            self.itemTunnel.title = [NSString stringWithFormat:@"远程 HTTP RPC: ● %@", displayAddr];
        }
        remoteShort = @" · RPC";
    } else if (snap.sshTunnelCount > 0) {
        self.itemTunnel.title = [NSString stringWithFormat:@"远程隧道 (Linux): ● 已连接 (%ld)", (long)snap.sshTunnelCount];
        remoteShort = @" · 隧道已连";
    } else {
        self.itemTunnel.title = @"远程访问: ○ 未开启";
    }

    self.statusItem.button.toolTip = [NSString stringWithFormat:@"Agent Browser: %@ · %@ 页%@",
                                      self.itemHeader.title, tabsText, remoteShort];

    if (snap.daemonHealth && snap.daemonHealth.viewerEnabled && snap.daemonHealth.viewerURL.length > 0) {
        self.itemOpenViewer.hidden = NO;
        self.itemOpenViewer.enabled = !self.busy;
    } else {
        self.itemOpenViewer.hidden = YES;
    }

    [self updateButtonsWithSnapshot:snap];
}

- (void)updateButtonsWithSnapshot:(ABSnapshot *)snap {
    if (self.busy) {
        for (NSMenuItem *it in @[self.itemStart, self.itemStop, self.itemRestart, self.itemRestartDaemon, self.itemChromeOnly]) {
            it.enabled = NO;
        }
        return;
    }
    BOOL anyOn = snap.chromeCDPReady || snap.chromeJob.running || snap.daemonJob.running || snap.daemonHealth != nil;
    BOOL bothReady = ([snap overallState] == ABOverallStateRunning);

    self.itemStart.enabled = !bothReady;
    self.itemStop.enabled = anyOn;
    self.itemRestart.enabled = anyOn;
    self.itemRestartDaemon.enabled = snap.chromeCDPReady || snap.daemonJob.running;
    self.itemChromeOnly.enabled = !snap.chromeCDPReady && !snap.chromeJob.running;
}

- (void)runCLI:(NSArray<NSString *> *)args {
    if (self.busy) return;
    self.busy = YES;
    if (self.latestSnapshot) {
        [self updateButtonsWithSnapshot:self.latestSnapshot];
    }
    ABConfig *cfg = self.latestSnapshot.config ?: [ABConfig load];
    __weak typeof(self) weakSelf = self;

    dispatch_async(self.actionQueue, ^{
        NSTask *task = [NSTask new];
        if ([[NSFileManager defaultManager] isExecutableFileAtPath:cfg.cliPath]) {
            task.executableURL = [NSURL fileURLWithPath:cfg.cliPath];
            task.arguments = args;
        } else {
            task.executableURL = [NSURL fileURLWithPath:@"/usr/bin/env"];
            task.arguments = [@[@"agent-browser"] arrayByAddingObjectsFromArray:args];
        }

        NSMutableDictionary *env = [NSProcessInfo.processInfo.environment mutableCopy];
        NSString *home = NSHomeDirectory();
        NSString *prefix = [NSString stringWithFormat:@"%@/.local/bin:%@/.asdf/shims:%@/.local/share/mise/shims:/opt/homebrew/bin:/usr/local/bin:/usr/bin:/bin", home, home, home];
        NSString *curPath = env[@"PATH"];
        env[@"PATH"] = curPath.length > 0 ? [NSString stringWithFormat:@"%@:%@", prefix, curPath] : prefix;
        task.environment = env;
        task.standardOutput = [NSFileHandle fileHandleWithNullDevice];
        task.standardError = [NSFileHandle fileHandleWithNullDevice];

        if ([task launchAndReturnError:nil]) {
            [task waitUntilExit];
        }

        ABSnapshot *snap = ABCollectSnapshot();
        dispatch_async(dispatch_get_main_queue(), ^{
            weakSelf.busy = NO;
            [weakSelf applySnapshot:snap];
        });
    });
}

- (void)onStart:(__unused id)sender { [self runCLI:@[@"start", @"--notify"]]; }
- (void)onStop:(__unused id)sender { [self runCLI:@[@"stop", @"--notify"]]; }
- (void)onRestart:(__unused id)sender { [self runCLI:@[@"restart", @"--notify"]]; }
- (void)onRestartDaemon:(__unused id)sender { [self runCLI:@[@"restart-daemon", @"--notify"]]; }
- (void)onChromeOnly:(__unused id)sender { [self runCLI:@[@"chrome", @"--notify"]]; }
- (void)onRefresh:(__unused id)sender { [self refreshNow]; }

- (void)onOpenViewer:(__unused id)sender {
    NSString *urlStr = self.latestSnapshot.daemonHealth.viewerURL;
    if (urlStr.length == 0) return;

    NSString *tokenFile = [NSHomeDirectory() stringByAppendingPathComponent:@".config/agent-browser/viewer-token"];
    NSString *raw = [NSString stringWithContentsOfFile:tokenFile encoding:NSUTF8StringEncoding error:nil];
    NSString *tok = [raw stringByTrimmingCharactersInSet:[NSCharacterSet whitespaceAndNewlineCharacterSet]];
    if (tok.length > 0) {
        NSString *enc = [tok stringByAddingPercentEncodingWithAllowedCharacters:[NSCharacterSet URLQueryAllowedCharacterSet]];
        if (enc.length > 0) {
            urlStr = [urlStr stringByAppendingFormat:@"%@token=%@", [urlStr containsString:@"?"] ? @"&" : @"?", enc];
        }
    }
    NSURL *url = [NSURL URLWithString:urlStr];
    if (url) {
        [[NSWorkspace sharedWorkspace] openURL:url];
    }
}

- (void)onOpenLogs:(__unused id)sender {
    NSString *logDir = self.latestSnapshot.config.logDir ?: [ABConfig load].logDir;
    [[NSFileManager defaultManager] createDirectoryAtPath:logDir withIntermediateDirectories:YES attributes:nil error:nil];
    [[NSWorkspace sharedWorkspace] openURL:[NSURL fileURLWithPath:logDir]];
}

- (void)onQuit:(__unused id)sender {
    [NSApp terminate:nil];
}

@end

int main(void) {
    @autoreleasepool {
        NSApplication *app = [NSApplication sharedApplication];
        [app setActivationPolicy:NSApplicationActivationPolicyAccessory];
        ABTrayAppDelegate *delegate = [ABTrayAppDelegate new];
        app.delegate = delegate;
        [app run];
    }
    return 0;
}
