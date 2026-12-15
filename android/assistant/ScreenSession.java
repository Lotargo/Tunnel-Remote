package dev.tunnelremote.assistant;

import android.app.KeyguardManager;
import android.app.assist.AssistStructure;
import android.content.*;
import android.graphics.Color;
import android.graphics.Rect;
import android.os.Bundle;
import android.service.voice.*;
import android.view.*;
import android.widget.*;
import java.util.ArrayDeque;

// One system gesture, one foreground window. Never bridge the structure into the WebView.
public final class ScreenSession extends VoiceInteractionSessionService {
    @Override public VoiceInteractionSession onNewSession(Bundle args) { return new Panel(this); }

    private static final class Panel extends VoiceInteractionSession {
        private AssistStructure structure;
        private TextView result;
        private Button inspect;
        private Button transfer;
        private Button open;
        private DirectPanel controls;
        private boolean active;
        private static final String EMPTY = "Нет доступа к тексту окна. Проверьте настройку «Использовать текст с экрана» для ассистента. Некоторые приложения скрывают содержимое.";

        Panel(Context context) { super(context); }

        private boolean locked() {
            return getContext().getSystemService(KeyguardManager.class).isDeviceLocked();
        }

        @Override public void onPrepareShow(Bundle args, int flags) {
            super.onPrepareShow(args, flags);
            clear();
            active = !locked();
        }

        @Override public void onShow(Bundle args, int flags) {
            super.onShow(args, flags);
            if (!active) { finish(); return; }
            getWindow().getWindow().addFlags(WindowManager.LayoutParams.FLAG_SECURE);
            update();
        }

        @Override public View onCreateContentView() {
            Context c = getContext();
            int gap = Math.round(18 * c.getResources().getDisplayMetrics().density);
            LinearLayout panel = new LinearLayout(c);
            panel.setOrientation(LinearLayout.VERTICAL);
            panel.setBackgroundColor(Color.rgb(17,17,17));
            panel.setPadding(gap, gap, gap, gap);
            panel.setOnApplyWindowInsetsListener((v, insets) -> {
                int bottom = insets.getInsets(WindowInsets.Type.systemBars()).bottom;
                v.setPadding(gap, gap, gap, gap + bottom);
                return insets;
            });
            TextView title = new TextView(c);
            title.setText("Tunnel / Assistant");
            title.setTextSize(21);
            title.setTextColor(Color.WHITE);
            panel.addView(title);
            result = new TextView(c);
            result.setTextSize(16);
            result.setTextColor(Color.rgb(218,218,218));
            result.setPadding(0, gap, 0, gap);
            panel.addView(result);
            inspect = new Button(c);
            inspect.setText("Разобрать экран");
            inspect.setAllCaps(false);
            inspect.setOnClickListener(v -> analyze());
            panel.addView(inspect);
            transfer = new Button(c);
            transfer.setText("Проверить в Tunnel");
            transfer.setAllCaps(false);
            transfer.setVisibility(View.GONE);
            transfer.setOnClickListener(v -> {
                if (!active || locked() || !PhoneReview.offer(result.getText().toString())) return;
                try {
                    c.startActivity(new Intent(c, AssistantActivity.class)
                        .addFlags(Intent.FLAG_ACTIVITY_NEW_TASK | Intent.FLAG_ACTIVITY_REORDER_TO_FRONT));
                } catch (RuntimeException ignored) {
                    Toast.makeText(c,"Вернитесь в Tunnel Assistant для проверки.",Toast.LENGTH_LONG).show();
                }
                hide();
            });
            panel.addView(transfer);
            open = new Button(c);
            open.setText("Открыть помощника");
            open.setAllCaps(false);
            open.setOnClickListener(v -> {
                if (!active || locked()) { finish(); return; }
                clear();
                try {
                    startAssistantActivity(new Intent(c, AssistantActivity.class).setAction(Intent.ACTION_ASSIST));
                } catch (RuntimeException unavailable) {
                    Toast.makeText(c, "Откройте помощника с ярлыка.", Toast.LENGTH_SHORT).show();
                } finally { hide(); }
            });
            panel.addView(open);
            controls = new DirectPanel(this,panel,result);
            ScrollView scroll = new ScrollView(c);
            scroll.addView(panel);
            FrameLayout frame = new FrameLayout(c);
            frame.addView(scroll, new FrameLayout.LayoutParams(-1, -2, Gravity.BOTTOM));
            frame.setOnClickListener(v -> hide());
            update();
            return frame;
        }

        @Override public void onHandleAssist(AssistState state) {
            if (!active || !state.isFocused() || locked()) return;
            structure = state.getAssistStructure();
            update();
            if (controls != null && PhoneReview.visiting()!=null) {
                ComponentName component = structure == null ? null : structure.getActivityComponent();
                controls.bind(PhoneReview.visiting(),state.getActivityId(),component);
                structure = null;
            }
        }

        private void update() {
            if (result == null) return;
            if (PhoneReview.visiting() != null) {
                inspect.setVisibility(View.GONE);
                transfer.setVisibility(View.GONE);
                open.setVisibility(View.GONE);
                if (!controls.bound()) result.setText("Проверяю приложение…");
                return;
            }
            open.setVisibility(View.VISIBLE);
            inspect.setVisibility(View.VISIBLE);
            transfer.setVisibility(View.GONE);
            inspect.setEnabled(structure != null);
            result.scrollTo(0, 0);
            result.setText(structure == null ? EMPTY : PhoneReview.selecting() ?
                "Запрошен текст окна. Проверьте результат в Tunnel и решите, передавать ли его на ПК." :
                "Выделю текст, время и кнопки в текущем окне. Результат останется на телефоне.");
        }

        private void analyze() {
            if (!active || locked()) { finish(); return; }
            AssistStructure current = structure;
            structure = null;
            if (current == null) return;
            inspect.setVisibility(View.GONE);
            try {
                if (current.getWindowNodeCount() < 1) { result.setText(EMPTY); return; }
                // Only the top window. Do not reach behind a blocked dialog.
                AssistStructure.WindowNode window = current.getWindowNodeAt(current.getWindowNodeCount()-1);
                AssistStructure.ViewNode root = window.getRootViewNode();
                if (root == null || root.isAssistBlocked()) { result.setText(EMPTY); return; }
                ScreenSummary summary = new ScreenSummary();
                ArrayDeque<VisibleNode> queue = new ArrayDeque<>();
                queue.add(new VisibleNode(root, 0, 0, new Rect(0, 0, window.getWidth(), window.getHeight())));
                int budget = 600;
                while (!queue.isEmpty() && budget-- > 0) {
                    VisibleNode region = queue.removeFirst();
                    AssistStructure.ViewNode node = region.node;
                    if (node.getVisibility() != View.VISIBLE || node.getAlpha() <= 0 || node.isAssistBlocked()
                        || node.getInputType() != 0 || node.getAutofillType() != View.AUTOFILL_TYPE_NONE
                        || String.valueOf(node.getClassName()).endsWith("EditText")) continue;
                    CharSequence text = node.getText();
                    summary.add(text == null || text.length() == 0 ? node.getContentDescription() : text,
                        node.isClickable() || node.isCheckable());
                    for (int i = 0; i < node.getChildCount(); i++) {
                        if (queue.size() >= budget) { summary.limitReached(); break; }
                        AssistStructure.ViewNode child = node.getChildAt(i);
                        if (child == null || child.getWidth() <= 0 || child.getHeight() <= 0) continue;
                        int x = region.x + child.getLeft() - node.getScrollX();
                        int y = region.y + child.getTop() - node.getScrollY();
                        Rect clip = new Rect(x, y, x + child.getWidth(), y + child.getHeight());
                        if (clip.intersect(region.clip)) queue.addLast(new VisibleNode(child, x, y, clip));
                    }
                }
                result.setText(summary.describe("На экране"));
                if (PhoneReview.selecting()) transfer.setVisibility(View.VISIBLE);
            } catch (RuntimeException unavailable) { result.setText(EMPTY); }
        }

        private static final class VisibleNode {
            final AssistStructure.ViewNode node;
            final int x, y;
            final Rect clip;
            VisibleNode(AssistStructure.ViewNode node, int x, int y, Rect clip) {
                this.node = node;
                this.x = x;
                this.y = y;
                this.clip = clip;
            }
        }

        private void clear() {
            active = false;
            if (controls != null) controls.detach();
            structure = null;
            if (result != null) result.setText("");
            if (transfer != null) transfer.setVisibility(View.GONE);
        }
        @Override public void onHide() { clear(); super.onHide(); }
        @Override public void onDestroy() { clear(); super.onDestroy(); }
        @Override public void onLockscreenShown() { clear(); finish(); }
    }
}
