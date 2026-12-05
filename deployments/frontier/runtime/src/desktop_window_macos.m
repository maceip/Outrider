#import <Cocoa/Cocoa.h>
#import <WebKit/WebKit.h>
#include <stdatomic.h>

@interface SilvectorWindowController
    : NSObject <NSApplicationDelegate, NSWindowDelegate, WKNavigationDelegate, WKUIDelegate, WKDownloadDelegate>
@property(nonatomic, strong) NSWindow *window;
@property(nonatomic, strong) WKWebView *webView;
@property(nonatomic, copy) NSString *initialURL;
@end

static atomic_bool g_stop_requested = false;

static void silvector_wake_and_stop(void) {
    NSApplication *app = [NSApplication sharedApplication];
    [app stop:nil];
    NSEvent *wake = [NSEvent otherEventWithType:NSEventTypeApplicationDefined
                                       location:NSZeroPoint
                                  modifierFlags:0
                                      timestamp:0
                                   windowNumber:0
                                        context:nil
                                        subtype:0
                                          data1:0
                                          data2:0];
    if (wake != nil) {
        [app postEvent:wake atStart:YES];
    }
}

@implementation SilvectorWindowController

- (void)setupMenus {
    NSApplication *app = [NSApplication sharedApplication];
    NSMenu *menubar = [[NSMenu alloc] init];

    NSMenuItem *appMenuItem = [[NSMenuItem alloc] init];
    [menubar addItem:appMenuItem];
    NSMenu *appMenu = [[NSMenu alloc] init];
    [appMenu addItemWithTitle:@"About Silvector"
                       action:@selector(orderFrontStandardAboutPanel:)
                keyEquivalent:@""];
    [appMenu addItem:[NSMenuItem separatorItem]];
    NSMenuItem *quitItem = [[NSMenuItem alloc] initWithTitle:@"Quit Silvector"
                                                      action:@selector(terminate:)
                                               keyEquivalent:@"q"];
    [appMenu addItem:quitItem];
    [appMenuItem setSubmenu:appMenu];

    NSMenuItem *viewMenuItem = [[NSMenuItem alloc] init];
    [menubar addItem:viewMenuItem];
    NSMenu *viewMenu = [[NSMenu alloc] initWithTitle:@"View"];
    NSMenuItem *reloadItem = [[NSMenuItem alloc] initWithTitle:@"Reload"
                                                        action:@selector(reloadWebView:)
                                                 keyEquivalent:@"r"];
    [reloadItem setTarget:self];
    [viewMenu addItem:reloadItem];
    [viewMenuItem setSubmenu:viewMenu];

    NSMenuItem *editMenuItem = [[NSMenuItem alloc] init];
    [menubar addItem:editMenuItem];
    NSMenu *editMenu = [[NSMenu alloc] initWithTitle:@"Edit"];
    [editMenu addItemWithTitle:@"Undo" action:@selector(undo:) keyEquivalent:@"z"];
    [editMenu addItemWithTitle:@"Redo" action:@selector(redo:) keyEquivalent:@"Z"];
    [editMenu addItem:[NSMenuItem separatorItem]];
    [editMenu addItemWithTitle:@"Cut" action:@selector(cut:) keyEquivalent:@"x"];
    [editMenu addItemWithTitle:@"Copy" action:@selector(copy:) keyEquivalent:@"c"];
    [editMenu addItemWithTitle:@"Paste" action:@selector(paste:) keyEquivalent:@"v"];
    [editMenu addItemWithTitle:@"Select All" action:@selector(selectAll:) keyEquivalent:@"a"];
    [editMenuItem setSubmenu:editMenu];

    NSMenuItem *windowMenuItem = [[NSMenuItem alloc] init];
    [menubar addItem:windowMenuItem];
    NSMenu *windowMenu = [[NSMenu alloc] initWithTitle:@"Window"];
    [windowMenu addItemWithTitle:@"Minimize"
                          action:@selector(performMiniaturize:)
                   keyEquivalent:@"m"];
    [windowMenu addItemWithTitle:@"Close Window"
                          action:@selector(performClose:)
                   keyEquivalent:@"w"];
    [windowMenuItem setSubmenu:windowMenu];
    [app setWindowsMenu:windowMenu];

    [app setMainMenu:menubar];
}

- (void)reloadWebView:(id)sender {
    (void)sender;
    [self.webView reload];
}

- (void)applicationDidFinishLaunching:(NSNotification *)notification {
    (void)notification;
    if (atomic_load(&g_stop_requested)) {
        silvector_wake_and_stop();
        return;
    }
    [self setupMenus];

    NSRect frame = NSMakeRect(0, 0, 1400, 880);
    NSUInteger style = NSWindowStyleMaskTitled | NSWindowStyleMaskClosable |
                       NSWindowStyleMaskMiniaturizable | NSWindowStyleMaskResizable;
    self.window = [[NSWindow alloc] initWithContentRect:frame
                                              styleMask:style
                                                backing:NSBackingStoreBuffered
                                                  defer:NO];
    [self.window setTitle:@"Silvector"];
    [self.window setMinSize:NSMakeSize(900, 600)];
    [self.window setDelegate:self];
    [self.window setBackgroundColor:[NSColor colorWithRed:0.043 green:0.055 blue:0.067 alpha:1.0]];
    [self.window center];

    WKWebViewConfiguration *config = [[WKWebViewConfiguration alloc] init];
    @try {
        [config.preferences setValue:@YES forKey:@"developerExtrasEnabled"];
    } @catch (NSException *exception) {
        (void)exception;
    }

    self.webView = [[WKWebView alloc] initWithFrame:[[self.window contentView] bounds]
                                      configuration:config];
    [self.webView setAutoresizingMask:NSViewWidthSizable | NSViewHeightSizable];
    [self.webView setNavigationDelegate:self];
    [self.webView setUIDelegate:self];

    [[self.window contentView] addSubview:self.webView];

    NSURL *url = [NSURL URLWithString:self.initialURL];
    if (url != nil) {
        [self.webView loadRequest:[NSURLRequest requestWithURL:url]];
    }

    [self.window makeKeyAndOrderFront:nil];
    [[NSApplication sharedApplication] activateIgnoringOtherApps:YES];
}

- (BOOL)applicationShouldTerminateAfterLastWindowClosed:(NSApplication *)sender {
    (void)sender;
    return YES;
}

- (NSApplicationTerminateReply)applicationShouldTerminate:(NSApplication *)sender {
    (void)sender;
    atomic_store(&g_stop_requested, true);
    if (self.window != nil) {
        [self.window orderOut:nil];
    }
    silvector_wake_and_stop();
    return NSTerminateCancel;
}

- (void)windowWillClose:(NSNotification *)notification {
    (void)notification;
    atomic_store(&g_stop_requested, true);
    if (self.webView != nil) {
        [self.webView setNavigationDelegate:nil];
        [self.webView setUIDelegate:nil];
    }
    if (self.window != nil) {
        [self.window setDelegate:nil];
    }
    silvector_wake_and_stop();
}

- (WKWebView *)webView:(WKWebView *)webView
    createWebViewWithConfiguration:(WKWebViewConfiguration *)configuration
               forNavigationAction:(WKNavigationAction *)navigationAction
                    windowFeatures:(WKWindowFeatures *)windowFeatures {
    (void)webView;
    (void)configuration;
    (void)windowFeatures;
    if (navigationAction.targetFrame == nil && navigationAction.request.URL != nil) {
        [[NSWorkspace sharedWorkspace] openURL:navigationAction.request.URL];
    }
    return nil;
}

- (void)webView:(WKWebView *)webView
    decidePolicyForNavigationAction:(WKNavigationAction *)navigationAction
                    decisionHandler:(void (^)(WKNavigationActionPolicy))decisionHandler {
    (void)webView;
    if (navigationAction.shouldPerformDownload) {
        decisionHandler(WKNavigationActionPolicyDownload);
        return;
    }
    NSURL *url = navigationAction.request.URL;
    NSString *host = url.host;
    if (host != nil && ![host isEqualToString:@"localhost"] && ![host isEqualToString:@"127.0.0.1"]) {
        [[NSWorkspace sharedWorkspace] openURL:url];
        decisionHandler(WKNavigationActionPolicyCancel);
        return;
    }
    decisionHandler(WKNavigationActionPolicyAllow);
}

- (void)webView:(WKWebView *)webView
    navigationAction:(WKNavigationAction *)navigationAction
    didBecomeDownload:(WKDownload *)download {
    (void)webView;
    (void)navigationAction;
    download.delegate = self;
}

- (void)webView:(WKWebView *)webView
    navigationResponse:(WKNavigationResponse *)navigationResponse
    didBecomeDownload:(WKDownload *)download {
    (void)webView;
    (void)navigationResponse;
    download.delegate = self;
}

- (void)download:(WKDownload *)download
    decideDestinationUsingResponse:(NSURLResponse *)response
                 suggestedFilename:(NSString *)suggestedFilename
                 completionHandler:(void (^)(NSURL * _Nullable destination))completionHandler {
    (void)download;
    (void)response;
    NSSavePanel *panel = [NSSavePanel savePanel];
    panel.nameFieldStringValue = suggestedFilename.length > 0 ? suggestedFilename : @"silvector-export.har";
    [panel beginSheetModalForWindow:self.window
                  completionHandler:^(NSModalResponse result) {
        if (result == NSModalResponseOK) {
            completionHandler(panel.URL);
        } else {
            completionHandler(nil);
        }
    }];
}

@end

int silvector_run_macos_window(const char *url_utf8) {
    if (url_utf8 == NULL) {
        return -1;
    }
    @autoreleasepool {
        atomic_store(&g_stop_requested, false);
        NSString *urlString = [NSString stringWithUTF8String:url_utf8];
        if (urlString == nil) {
            return -1;
        }
        NSApplication *app = [NSApplication sharedApplication];
        [app setActivationPolicy:NSApplicationActivationPolicyRegular];

        SilvectorWindowController *controller = [[SilvectorWindowController alloc] init];
        controller.initialURL = urlString;
        [app setDelegate:controller];
        [app run];
        [app setDelegate:nil];
    }
    return 0;
}

void silvector_stop_macos_window(void) {
    atomic_store(&g_stop_requested, true);
    dispatch_async(dispatch_get_main_queue(), ^{
        silvector_wake_and_stop();
    });
}
