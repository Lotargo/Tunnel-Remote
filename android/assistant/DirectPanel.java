package dev.tunnelremote.assistant;

import android.app.*;
import android.content.*;
import android.os.*;
import android.service.voice.VoiceInteractionSession;
import android.view.*;
import android.widget.*;
import java.util.*;

// A user-invoked voice session is the only holder of an Android ActivityId.
// No package-wide input injection. Actions are offered by the focused Activity.
final class DirectPanel {
    private static final String PREFIX = "tunnel.ui.v1.";
    private final VoiceInteractionSession session;
    private final Context context;
    private final TextView message;
    private final Button yes, no, stop, exit;
    private PhoneReview review;
    private VoiceInteractionSession.ActivityId activity;
    private CancellationSignal work;
    private boolean shared;
    private final Runnable countdown = new Runnable() {
        public void run() {
            if (review==null) return;
            long left = (review.remaining()+999)/1000;
            exit.setText("Вернуться в Tunnel  ·  " + left + " с");
            if (left>0) exit.postDelayed(this,1000);
        }
    };

    DirectPanel(VoiceInteractionSession session,LinearLayout layout,TextView message) {
        this.session = session;
        this.context = session.getContext();
        this.message = message;
        yes = button(layout,"Выполнить один раз");
        no = button(layout,"Отклонить");
        stop = button(layout,"Включить подтверждения");
        stop.setOnClickListener(v -> {
            if (review!=null && focused()) review.revoke();
        });
        exit = button(layout,"Вернуться в Tunnel");
        exit.setOnClickListener(v -> {
            if (!focused()) return;
            detach();
            try {
                context.startActivity(new Intent(context,AssistantActivity.class)
                    .addFlags(Intent.FLAG_ACTIVITY_NEW_TASK | Intent.FLAG_ACTIVITY_REORDER_TO_FRONT));
            } catch (RuntimeException e) {
                Toast.makeText(context,"Вернитесь в Tunnel Assistant.",Toast.LENGTH_SHORT).show();
            }
            session.hide();
        });
    }
    private static Button button(LinearLayout layout,String title) {
        Button b = new Button(layout.getContext());
        b.setAllCaps(false);
        b.setText(title);
        b.setFilterTouchesWhenObscured(true);
        b.setVisibility(View.GONE);
        layout.addView(b);
        return b;
    }
    private boolean focused() {
        return message.hasWindowFocus() && !context.getSystemService(KeyguardManager.class).isDeviceLocked();
    }
    boolean bound() { return review!=null; }
    boolean ready() { return bound() && activity!=null && review.remaining()>0 && focused(); }
    void bind(PhoneReview owner,VoiceInteractionSession.ActivityId id,ComponentName component) {
        if (bound() || owner.pending()==null) return;
        review=owner;
        owner.attach(this);
        exit.setVisibility(View.VISIBLE);
        countdown.run();
        if (component==null || !owner.target().equals(component.getPackageName()) || id==null) {
            done(owner.pending(),"unavailable","","Не удалось подтвердить выбранное приложение.");
            return;
        }
        activity=id;
        if (owner.automatic()) {
            stop.setText("Включить подтверждения · " + owner.target());
            stop.setVisibility(View.VISIBLE);
        }
        request(owner.pending(),"controls",owner.target());
    }
    void clear() {
        if (work!=null) {
            CancellationSignal old=work;
            work=null;
            old.cancel();
        }
        yes.setVisibility(View.GONE);
        no.setVisibility(View.GONE);
        yes.setOnClickListener(null);
        no.setOnClickListener(null);
    }
    void revoked() {
        stop.setVisibility(View.GONE);
        String id = review.pending();
        if (id!=null) done(id,"cancelled","","Подтверждения включены. Проверьте последнее действие.");
        else message.setText("Подтверждения включены.");
    }
    void expired() {
        clear();
        message.setText("Время запроса истекло.");
    }
    void dismiss() {
        detach();
        session.hide();
    }
    void detach() {
        clear();
        shared=false;
        stop.setVisibility(View.GONE);
        exit.removeCallbacks(countdown);
        exit.setVisibility(View.GONE);
        PhoneReview old=review;
        activity=null;
        review=null;
        if (old!=null) old.release(this);
    }
    private boolean current(String token) {
        return review!=null && token!=null && token.equals(review.pending());
    }
    private void done(String token,String status,String data,String hint) {
        if (!current(token)) return;
        clear();
        message.setText(hint);
        review.complete(token,status,data);
    }
    private void missing(String token) {
        done(token,"unavailable","","Действие недоступно. Запросите список команд или вернитесь в Tunnel.");
    }
    void request(String token,String action,String value) {
        if (!current(token)) return;
        clear();
        if (value==null || value.length()>180 || value.matches("(?s).*[\\p{Cc}\\p{Cf}\\p{Zl}\\p{Zp}].*")) {
            missing(token); return;
        }
        String pkg=review.target();
        String[] parts=value.split(" ",2);
        String[] key=parts[0].split("/",-1);
        boolean list="controls".equals(action);
        boolean type="type".equals(action);
        if ((!list && !shared) || !pkg.equals(key[0]) || (type ? parts.length!=2 || parts[1].trim().isEmpty() : parts.length!=1)
            || !(list || "back".equals(action) ? key.length==1 :
                key.length==2 && ("scroll".equals(action) ? key[1].matches("up|down") :
                    (type || "tap".equals(action)) && key[1].matches("[a-z][a-z0-9_]{0,39}")))) {
            missing(token); return;
        }
        String wanted=action+(key.length==2 ? "."+key[1] : "");
        String text=type ? parts[1] : null;
        message.setText("Проверяю команды приложения…");
        CancellationSignal signal = work = new CancellationSignal();
        message.postDelayed(()->{
            if (work==signal && yes.getVisibility()!=View.VISIBLE) missing(token);
        },6000);
        try {
            session.requestDirectActions(activity,signal,context.getMainExecutor(), actions->{
                if (work!=signal || !current(token)) return;
                try {
                    Map<String,DirectAction> choices=new LinkedHashMap<>();
                    Map<String,String> labels=new LinkedHashMap<>();
                    if (actions==null || actions.size()>64) { missing(token); return; }
                    for (DirectAction a:actions) {
                        if (!a.getId().startsWith(PREFIX)) continue;
                        String id=a.getId().substring(PREFIX.length());
                        if (!id.matches("back|scroll\\.(up|down)|(tap|type)\\.[a-z][a-z0-9_]{0,39}")) continue;
                        if (choices.put(id,a)!=null) { missing(token); return; }
                        labels.put(id,DeviceTools.label(a.getExtras()==null ? "" : a.getExtras().getString("title","")));
                    }
                    if (choices.isEmpty() || (!list && !choices.containsKey(wanted))) { missing(token); return; }
                    List<String> rows=new ArrayList<>();
                    labels.forEach((id,label)->rows.add(id+"   "+label));
                    String preview=pkg+"\n\n"+(list ? String.join("\n",rows) :
                        wanted+"   "+labels.get(wanted)+(type ? "\n\nТекст для ввода\n«"+text+"»" : ""));
                    if (preview.length()>6000) { missing(token); return; }
                    if (review.automatic()) {
                        automatic(token,signal,list ? preview : null,choices.get(wanted),text,10);
                        return;
                    }
                    message.setText((list ? "Передать команды на ПК?\n" : "Запрос с ПК\n")+preview);
                    yes.setText(list ? "Передать команды" : "Выполнить один раз");
                    yes.setVisibility(View.VISIBLE);
                    no.setVisibility(View.VISIBLE);
                    no.setOnClickListener(v->done(token,"denied","","Отклонено. Ожидаю запрос."));
                    yes.setOnClickListener(v->{
                        if (work!=signal || !current(token) || !ready()) return;
                        if (list) {
                            shared=true;
                            done(token,"approved",preview,"Команды переданы. Ожидаю запрос.");
                        }
                        else perform(token,choices.get(wanted),text);
                    });
                } catch (RuntimeException invalid) { missing(token); }
            });
        } catch (RuntimeException unavailable) { missing(token); }
    }

    // Android may deliver the initial command list just before the panel gains focus.
    private void automatic(String token,CancellationSignal signal,String list,DirectAction action,String text,int retries) {
        if (work!=signal || !current(token) || !review.automatic()) return;
        if (!ready()) {
            if (list!=null && !shared && retries>0)
                message.postDelayed(()->automatic(token,signal,list,action,text,retries-1),80);
            else missing(token);
            return;
        }
        if (list!=null) {
            shared=true;
            done(token,"approved",list,"Без подтверждений · Команды переданы");
        } else perform(token,action,text);
    }

    private void perform(String token,DirectAction action,String text) {
        clear();
        message.setText("Выполняю…");
        Bundle input=new Bundle();
        if (text!=null) input.putString("text",text);
        CancellationSignal signal=work=new CancellationSignal();
        try {
            message.postDelayed(()->{
                if (work==signal) done(token,"unavailable","","Нет подтверждения от приложения. Проверьте результат перед повтором.");
            },6000);
            session.performDirectAction(action,input,signal,context.getMainExecutor(),result->{
                if (work!=signal || !current(token)) return;
                try {
                    if (ready() && result!=null && result.getBoolean("performed",false)) {
                        String label=review.automatic() ? "Без подтверждений · " + action.getId().substring(PREFIX.length()) : "Выполнено. Ожидаю запрос.";
                        done(token,"approved","Приложение подтвердило действие",label);
                    } else missing(token);
                } catch (RuntimeException invalid) { missing(token); }
            });
        } catch (RuntimeException unavailable) { missing(token); }
    }
}
