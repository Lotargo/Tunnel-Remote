package dev.tunnelremote.lists;

import android.app.*;
import android.graphics.Color;
import android.os.*;
import android.view.*;
import android.widget.*;
import java.util.*;
import java.util.function.Consumer;
import org.json.JSONArray;

// Offline companion. The same handlers serve local taps and app-defined Direct Actions.
// No stored items, field contents or generated UI trees are returned to the assistant.
public final class ListsActivity extends Activity {
    private final String prefix = "tunnel.ui.v1.";
    private JSONArray items;
    private ScrollView scroll;
    private LinearLayout body;
    private EditText field;
    private Button add, help, back;
    private boolean guide, visible;
    private int dp(int n) { return Math.round(n*getResources().getDisplayMetrics().density); }

    @Override public void onCreate(Bundle state) {
        super.onCreate(state);
        try { items = new JSONArray(getPreferences(0).getString("items","[]")); }
        catch (org.json.JSONException ignored) { items = new JSONArray(); }
        scroll = new ScrollView(this);
        scroll.setBackgroundColor(Color.rgb(17,17,17));
        body = new LinearLayout(this);
        body.setPadding(dp(20),dp(26),dp(20),dp(40));
        body.setOrientation(LinearLayout.VERTICAL);
        scroll.addView(body);
        field = new EditText(this);
        field.setHint("Новое дело");
        field.setSingleLine();
        field.setFilters(new android.text.InputFilter[]{new android.text.InputFilter.LengthFilter(180)});
        field.setImportantForAutofill(View.IMPORTANT_FOR_AUTOFILL_NO);
        add = button("Добавить",v -> insert());
        help = button("Как пользоваться",v -> render(true));
        back = button("К списку",v -> render(false));
        setContentView(scroll);
        render(false);
    }
    private Button button(String text, View.OnClickListener action) {
        Button b = new Button(this);
        b.setAllCaps(false);
        b.setText(text);
        b.setOnClickListener(action);
        return b;
    }
    private void label(String text, int size) {
        TextView view = new TextView(this);
        view.setTextSize(size);
        view.setTextColor(size >= 22 ? Color.WHITE : Color.LTGRAY);
        view.setPadding(0,dp(14),0,dp(12));
        view.setText(text);
        body.addView(view);
    }
    private void save() { getPreferences(0).edit().putString("items",items.toString()).apply(); }
    private boolean canAdd() { return items.length()<100 && !field.getText().toString().trim().isEmpty(); }
    private void insert() {
        if (!canAdd()) return;
        items.put(field.getText().toString().trim());
        save();
        field.setText("");
        render(false);
    }
    private void render(boolean showGuide) {
        guide = showGuide;
        body.removeAllViews();
        scroll.scrollTo(0,0);
        label("Tunnel   /   Lists",16);
        if (guide) {
            label("Как пользоваться",30);
            label("Новое дело",22);
            label("Введите короткий текст и нажмите «Добавить». В списке можно хранить до 100 дел. Для удаления выполненного дела нажмите на строку и подтвердите удаление.",17);
            label("На телефоне",22);
            label("Список хранится в приложении. Он работает без сети. Справку можно закрыть кнопкой «К списку».",17);
            label("С компьютера",22);
            label("Подключите Tunnel Assistant и разрешите запросы к устройству. Попросите агента показать действия Tunnel Lists. После открытия списка вызовите помощника системным жестом.",17);
            label("Подтверждения",22);
            label("Проверьте действие и текст в панели помощника. Ввод заменяет черновик. Для добавления дела понадобится отдельное нажатие. Удалять записи можно только вручную.",17);
            body.addView(back);
        } else {
            label("Мои дела",32);
            label(items.length()==100 ? "Список заполнен" : "На телефоне  ·  " + items.length() + " из 100",16);
            body.addView(field);
            body.addView(add);
            body.addView(help);
            for (int i=items.length()-1;i>=0;i--) {
                int index = i;
                body.addView(button(items.optString(i),v->new AlertDialog.Builder(this)
                    .setTitle("Удалить дело?").setMessage(items.optString(index))
                    .setNegativeButton("Отмена",null).setPositiveButton("Удалить",(d,k)->{
                        items.remove(index); save(); render(false);
                    }).show()));
            }
        }
        scroll.post(()->{ if (visible && getVoiceInteractor()!=null) getVoiceInteractor().notifyDirectActionsChanged(); });
    }

    @Override public void onBackPressed() { if (guide) render(false); else super.onBackPressed(); }
    @Override protected void onStart() { super.onStart(); visible=true; }
    @Override protected void onStop() { visible=false; super.onStop(); }
    private Map<String,String> actions() {
        Map<String,String> options = new LinkedHashMap<>();
        if (!visible || getSystemService(KeyguardManager.class).isDeviceLocked()) return options;
        if (guide) options.put("back","К списку");
        else {
            if (items.length()<100) options.put("type.item","Заменить черновик дела");
            if (canAdd()) options.put("tap.add","Добавить дело");
            options.put("tap.help","Как пользоваться");
        }
        if (scroll.canScrollVertically(1)) options.put("scroll.down","Прокрутить вниз");
        if (scroll.canScrollVertically(-1)) options.put("scroll.up","Прокрутить вверх");
        return options;
    }
    @Override public void onGetDirectActions(CancellationSignal cancel,Consumer<List<DirectAction>> callback) {
        List<DirectAction> list = new ArrayList<>();
        if (!cancel.isCanceled()) actions().forEach((id,title)->{
            Bundle meta = new Bundle();
            meta.putString("title",title);
            list.add(new DirectAction.Builder(prefix+id).setExtras(meta)
                .setLocusId(new android.content.LocusId(guide ? "guide" : "list")).build());
        });
        callback.accept(list);
    }
    @Override public void onPerformDirectAction(String id, Bundle args, CancellationSignal cancel, Consumer<Bundle> callback) {
        Bundle result = new Bundle();
        if (!cancel.isCanceled() && id.startsWith(prefix) && actions().containsKey(id.substring(prefix.length()))) {
            boolean ok = false;
            switch(id.substring(prefix.length())) {
                case "type.item":
                    String text = args.getString("text","");
                    if (text.matches("[^\\p{C}\\p{Zl}\\p{Zp}]{1,180}") && !text.trim().isEmpty()) {
                        field.setText(text);
                        ok = true;
                    }
                    break;
                case "tap.add": ok=add.performClick(); break;
                case "tap.help": ok=help.performClick(); break;
                case "back": ok=back.performClick(); break;
                case "scroll.down": case "scroll.up":
                    int y = scroll.getScrollY();
                    scroll.scrollBy(0, (id.endsWith(".down") ? 1 : -1)*scroll.getHeight()*2/3);
                    ok = y != scroll.getScrollY();
                    break;
            }
            result.putBoolean("performed",ok);
        }
        callback.accept(result);
    }
}
