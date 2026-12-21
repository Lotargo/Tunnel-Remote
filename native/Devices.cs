using System;
using System.Collections.Generic;
using System.Windows;
using System.Windows.Controls;
using Microsoft.Win32;

internal sealed partial class App
{
    class DeviceContact
    {
        public string id {get;set;}
        public string name {get;set;}
        public string os {get;set;}
        public string status {get;set;}
        public string access {get;set;}
        public long last {get;set;}
        public string[] agents {get;set;}
    }
    class ConnectionRecord
    {
        public long time {get;set;}
        public string id {get;set;}
        public string @event {get;set;}
    }
    class DeviceBook
    {
        public string id {get;set;}
        public string name {get;set;}
        public bool enabled {get;set;}
        public bool ask {get;set;}
        public bool notify {get;set;}
        public bool reconnect {get;set;}
        public bool online {get;set;}
        public bool local {get;set;}
        public bool pending {get;set;}
        public bool permanent {get;set;}
        public bool passwordPairing {get;set;}
        public long temporary {get;set;}
        public string code {get;set;}
        public string permission {get;set;}
        public string temporaryScope {get;set;}
        public string info {get;set;}
        public string alert {get;set;}
        public DeviceContact[] contacts {get;set;}
        public ConnectionRecord[] history {get;set;}
    }

    TextBlock deviceInfo, presence, permission, history;
    TextBox peerId, deviceName;
    PasswordBox peerPassword, ownPassword;
    Button myId, tempCode, cancelLink, clearPassword, clearTemp;
    StackPanel deviceRows;
    CheckBox enabledDevices, askDevice, notifyDevice, retryDevice, tempLogin, startupDevice, passwordPairing;
    string ownId, oneTime;
    const string StartupPath = @"Software\Microsoft\Windows\CurrentVersion\Run";
    const string StartupValue = "Tunnel Remote";

    Button DeviceButton(Panel panel, string caption, Action click)
    {
        var b = new Button { Content = caption, Height = 38, Margin = new Thickness(0,4,0,4) };
        b.SetResourceReference(Button.BackgroundProperty,"Active");
        b.Click += delegate { click(); };
        panel.Children.Add(b);
        return b;
    }
    StackPanel DeviceGroup(Panel panel, string text)
    {
        var stack = new StackPanel();
        var group = new Expander { Header = text, Content = stack, Margin = new Thickness(0,9,0,6) };
        group.SetResourceReference(Control.ForegroundProperty,"Strong");
        panel.Children.Add(group);
        return stack;
    }
    TextBlock DeviceText(Panel panel, string text)
    {
        var label = new TextBlock { Text = text, Style = (Style)window.Resources["Small"], Margin = new Thickness(0,6,0,6) };
        panel.Children.Add(label);
        return label;
    }
    TextBox DeviceField(Panel panel, string tag, int max)
    {
        var input = new TextBox { Tag = tag, MaxLength = max };
        panel.Children.Add(new Border { Style = (Style)window.Resources["Field"], Child = input, Margin = new Thickness(0,6,0,0) });
        return input;
    }
    PasswordBox SecretField(Panel panel, string caption)
    {
        DeviceText(panel,caption);
        var input = new PasswordBox { Height = 38, Padding = new Thickness(8), MaxLength = 128 };
        panel.Children.Add(input);
        return input;
    }
    CheckBox DeviceSwitch(Panel panel, string label)
    {
        var check = new CheckBox { Content = new TextBlock { Text=label, TextWrapping=TextWrapping.Wrap }, Margin = new Thickness(0,6,0,6) };
        check.SetResourceReference(Control.ForegroundProperty,"Secondary");
        panel.Children.Add(check);
        return check;
    }
    void DeviceCommand(object command)
    {
        Send(new { action = "devices", command });
    }
    void DeviceAccess(object command, string confirmation = null)
    {
        if (running || phone || (serving && IsServer)) {
            deviceInfo.Text = "Завершите сеанс. Выберите локальную сеть или интернет."; return;
        }
        var preset = new Dictionary<string,object> { {"action",serving?"host":"client"}, {"workspace",workspaceMode.IsChecked==true} };
        string scope = workspaceMode.IsChecked==true ? "Предоставить ИИ-агентов" : "Клиент ПК";
        if (serving) {
            if (grant.SelectedIndex==0) { preset["full"]=true; scope="Полный доступ к ПК"; }
            else {
                scope = path.Text.Trim();
                if (scope.Length==0) {deviceInfo.Text="Выберите папку или профиль.";return;}
                preset[grant.SelectedIndex==1?"folder":"profile"]=scope;
                scope=(grant.SelectedIndex==1?"Чтение · ":"Профиль · ")+scope;
            }
            if (!IsInternet) preset["bind"]=network.SelectedItem.ToString();
            if (workspaceMode.IsChecked==true) scope+=" · ИИ";
        }
        if (confirmation!=null && MessageBox.Show(window,scope+"\n\n"+confirmation,
            "Доступ по паролю",MessageBoxButton.YesNo,MessageBoxImage.Question,MessageBoxResult.No)!=MessageBoxResult.Yes) return;
        Send(new { action="devices",command,preset });
    }
    void SetupDevices()
    {
        var section=Get<Expander>("Devices");
        var panel=Get<StackPanel>("DevicePanel");
        section.Expanded += (s,e)=>{if(e.OriginalSource==section) DeviceCommand(new {op="visible",visible=true});};
        section.Collapsed += (s,e)=>{
            if(e.OriginalSource!=section) return;
            peerPassword.Clear();ownPassword.Clear();DeviceCommand(new {op="visible",visible=false});
        };
        myId=DeviceButton(panel,"ID устройства",delegate {if(ownId!=null) CopyText(ownId);});
        myId.ToolTip="Скопировать ID";
        presence=DeviceText(panel,"");
        deviceInfo=DeviceText(panel,"");
        deviceRows=new StackPanel(); panel.Children.Add(deviceRows);
        cancelLink=DeviceButton(panel,"Остановить подключение",delegate {DeviceCommand(new {op="cancel"});});
        Show(cancelLink,false);
        DeviceButton(panel,"Обновить статусы",delegate {DeviceCommand(new {op="refresh"});});
        var login=DeviceGroup(panel,"Войти по ID и паролю");
        peerId=DeviceField(login,"ID устройства",16);
        peerPassword=SecretField(login,"Пароль устройства");
        tempLogin=DeviceSwitch(login,"Временный пароль");
        DeviceText(login,"Для взаимного доступа к ПК выберите «Хост» в обычном режиме и права на каждом компьютере. Для рабочей области используйте роли «Хост» и «Клиент».");
        var pairButton=DeviceButton(login,"Сопрячь и сохранить",delegate {
            DeviceAccess(new {op="pair",id=peerId.Text.Replace(" ",""),password=peerPassword.Password});
            peerPassword.Clear();
        });
        tempLogin.Click += delegate {pairButton.IsEnabled=tempLogin.IsChecked!=true;};
        DeviceButton(login,"Войти на один сеанс",delegate {
            DeviceAccess(new {op="login",id=peerId.Text.Replace(" ",""),password=peerPassword.Password,temporary=tempLogin.IsChecked==true});
            peerPassword.Clear();
        });
        var passwords=DeviceGroup(panel,"Доступ по паролю");
        DeviceText(passwords,"Сначала выберите роль и права в главном окне. Они сохранятся для этого пароля.");
        permission=DeviceText(passwords,"");
        ownPassword=SecretField(passwords,"Новый пароль от 12 символов");
        DeviceButton(passwords,"Задать постоянный пароль",delegate {
            DeviceAccess(new {op="password",password=ownPassword.Password},
                "Разрешить вход и сохранение доверенных устройств с этими правами по постоянному паролю?");
            ownPassword.Clear();
        });
        passwordPairing=DeviceSwitch(passwords,"Разрешать сопряжение по постоянному паролю");
        passwordPairing.Click += delegate {DeviceCommand(new {op="passwordPairing",enabled=passwordPairing.IsChecked==true});};
        Show(passwordPairing,false);
        clearPassword=DeviceButton(passwords,"Отключить постоянный пароль",delegate {DeviceCommand(new {op="clearPassword"});});
        DeviceButton(passwords,"Разовый пароль на 10 минут",delegate {DeviceAccess(new {op="temp"},
            "Разрешить вход по временному паролю с этими правами, пока Tunnel Remote запущен?");});
        tempCode=DeviceButton(passwords,"",delegate {if(oneTime!=null) CopyText(oneTime);});
        clearTemp=DeviceButton(passwords,"Отозвать разовый пароль",delegate {DeviceCommand(new {op="clearTemp"});});
        Show(tempCode,false);Show(clearTemp,false);
        var settings=DeviceGroup(panel,"Настройки и история");
        deviceName=DeviceField(settings,"Имя устройства",48);
        enabledDevices=DeviceSwitch(settings,"Принимать подключения в фоне");
        askDevice=DeviceSwitch(settings,"Всегда подтверждать вручную");
        notifyDevice=DeviceSwitch(settings,"Уведомлять о появлении в сети");
        retryDevice=DeviceSwitch(settings,"Восстанавливать связь");
        startupDevice=DeviceSwitch(settings,"Запускать при входе в Windows");
        try { startupDevice.IsChecked=Registry.GetValue(@"HKEY_CURRENT_USER\"+StartupPath,StartupValue,null)!=null; }
        catch {startupDevice.IsEnabled=false;}
        DeviceButton(settings,"Сохранить настройки",delegate {
            DeviceCommand(new {op="settings",name=deviceName.Text,enabled=enabledDevices.IsChecked==true,
                ask=askDevice.IsChecked==true,notify=notifyDevice.IsChecked==true,reconnect=retryDevice.IsChecked==true});
            if (startupDevice.IsEnabled) try {
                using (var key=Registry.CurrentUser.CreateSubKey(StartupPath)) {
                    if (startupDevice.IsChecked==true) key.SetValue(StartupValue,"\""+System.Reflection.Assembly.GetExecutingAssembly().Location+"\"");
                    else key.DeleteValue(StartupValue,false);
                }
            } catch { Warn("Не удалось изменить настройку автозапуска."); }
        });
        history=DeviceText(settings,"");
    }
    static string When(long time)
    {
        return DateTimeOffset.FromUnixTimeMilliseconds(time).LocalDateTime.ToString("dd.MM HH:mm");
    }
    void RenderDevices(DeviceBook bookData)
    {
        var d=bookData;
        if (d==null) return;
        if (ownId==null) {
            deviceName.Text=d.name;
            askDevice.IsChecked=d.ask; notifyDevice.IsChecked=d.notify; retryDevice.IsChecked=d.reconnect;
        }
        ownId=d.id;
        enabledDevices.IsChecked=d.enabled;
        myId.Content="ID   "+d.id.Insert(8," ").Insert(4," ")+"    ·    Копировать";
        presence.Text=d.name+" · "+(!d.enabled?"Приём отключён":d.online?"Интернет и локальная сеть":d.local?"Локальная сеть":"Подключение…");
        if (d.info!=null) deviceInfo.Text=d.info;
        else if (!d.pending && deviceInfo.Text.StartsWith("Подключение к ")) deviceInfo.Text="";
        if (d.alert!=null && tray!=null && tray.Visible) tray.ShowBalloonTip(3000,"Tunnel Remote",d.alert,System.Windows.Forms.ToolTipIcon.Info);
        permission.Text=d.permanent?"Постоянный пароль · "+d.permission:"Постоянный пароль не задан";
        if (d.temporary>0) permission.Text+="\nРазовый · "+d.temporaryScope+" · до "+When(d.temporary);
        Show(clearPassword,d.permanent);
        Show(passwordPairing,d.permanent);
        passwordPairing.IsChecked=d.passwordPairing;
        if (d.code!=null) oneTime=d.code;
        if (d.temporary==0) oneTime=null;
        Show(tempCode,oneTime!=null);
        Show(clearTemp,oneTime!=null);
        tempCode.Content=oneTime+" · Копировать";
        Show(cancelLink,d.pending && !running);
        deviceRows.Children.Clear();
        if (d.contacts.Length==0) DeviceText(deviceRows,"Добавьте устройство по ID и постоянному паролю или сохраните связь при подключении по приглашению.");
        foreach (var item in d.contacts) {
            var row=item;
            var title=DeviceText(deviceRows,row.name+" · "+row.status);
            title.FontWeight=FontWeights.SemiBold;
            title.SetResourceReference(TextBlock.ForegroundProperty,"Strong");
            DeviceText(deviceRows,row.os+" · "+row.id+"\n"+row.access+
                (row.agents.Length>0?"\n"+String.Join(" · ",row.agents):"")+
                (row.last>0?"\nПоследняя связь "+When(row.last):""));
            if(!running) DeviceButton(deviceRows,"Подключиться",delegate {DeviceCommand(new {op="connect",id=row.id});}).IsEnabled=!d.pending && d.enabled;
            DeviceButton(deviceRows,"Забыть устройство",delegate {
                if(MessageBox.Show(window,"Отозвать доступ и завершить связь с "+row.name+"?", "Мои устройства",
                    MessageBoxButton.YesNo,MessageBoxImage.Question,MessageBoxResult.No)==MessageBoxResult.Yes)
                    DeviceCommand(new {op="forget",id=row.id});
            });
        }
        var list=new System.Text.StringBuilder();
        foreach(var entry in d.history) list.AppendLine(When(entry.time)+" · "+entry.id+"\n"+entry.@event+"\n");
        history.Text=list.ToString();
    }
}
