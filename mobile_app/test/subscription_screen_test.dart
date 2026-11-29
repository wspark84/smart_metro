import 'package:flutter/foundation.dart';
import 'package:flutter/material.dart';
import 'package:flutter_test/flutter_test.dart';
import 'package:shared_preferences_platform_interface/in_memory_shared_preferences_async.dart';
import 'package:shared_preferences_platform_interface/shared_preferences_async_platform_interface.dart';
import 'package:buswakeup_mobile/core/network/mobile_api_client.dart';
import 'package:buswakeup_mobile/core/network/play_billing.dart';
import 'package:buswakeup_mobile/features/subscription/subscription_screen.dart';

void main() {
  setUp(() { SharedPreferencesAsyncPlatform.instance=InMemorySharedPreferencesAsync.empty(); });
  tearDown(() { SharedPreferencesAsyncPlatform.instance=null; });
  testWidgets('unconfigured subscription explains free home and cannot charge', (tester) async {
    // Tall enough that the whole (lazily built) list is on screen.
    await tester.binding.setSurfaceSize(const Size(800, 3200));
    addTearDown(() => tester.binding.setSurfaceSize(null));
    final billing=PlayBilling(MobileApiClient(),'test');
    await tester.pumpWidget(MaterialApp(home:SubscriptionScreen(billing:billing)));
    expect(find.text('100원'),findsOneWidget);
    expect(find.text('왜 유료인가요?'),findsOneWidget);
    expect(find.text('오늘 하루 알림은 구독하지 않아도 계속 무료예요.'),findsOneWidget);
    expect(find.text('월 3,000원 · 매월 자동 갱신'),findsOneWidget);
    expect(tester.widget<FilledButton>(find.byType(FilledButton)).onPressed,isNull);
    await tester.pumpWidget(const SizedBox());billing.dispose();
  });
  testWidgets('verified subscriber does not see a duplicate purchase button', (tester) async {
    final billing=PlayBilling(MobileApiClient(),'test')..status={'active':true,'autoRenew':true,'expiresAt':'2026-12-16T02:03:56.696Z'};
    await tester.pumpWidget(MaterialApp(home:SubscriptionScreen(billing:billing)));
    expect(find.text('매일 자동 알림 구독 중'),findsOneWidget);
    expect(find.text('다음 결제일: 2026년 12월 16일(수) 오전 11:03'),findsOneWidget);
    expect(find.byType(FilledButton),findsNothing);
    expect(find.text('구독 관리 · 해지'),findsOneWidget);
    await tester.pumpWidget(const SizedBox());billing.dispose();
  });
  testWidgets('iPhone copy promises Time Sensitive alerts, not silent-mode voice', (tester) async {
    await tester.binding.setSurfaceSize(const Size(800, 3200));
    addTearDown(() => tester.binding.setSurfaceSize(null));
    debugDefaultTargetPlatformOverride = TargetPlatform.iOS;
    final billing=PlayBilling(MobileApiClient(),'test');
    try {
      await tester.pumpWidget(MaterialApp(home:SubscriptionScreen(billing:billing)));
      expect(find.textContaining('즉시 알림'),findsOneWidget);
      expect(find.textContaining('목소리'),findsNothing);
      expect(find.textContaining('Google Play'),findsNothing);
      await tester.pumpWidget(const SizedBox());
    } finally {
      debugDefaultTargetPlatformOverride = null;
      billing.dispose();
    }
  });
}
