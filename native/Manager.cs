using System;
using System.Collections.Generic;
using System.Linq;
using System.Reflection;
using System.Windows;
using System.Windows.Controls;
using System.Windows.Input;
using System.Windows.Markup;
using Forms = System.Windows.Forms;

internal sealed partial class App
{
    internal sealed class DirectoryItem
    {
        public string name { get; set; }
        public bool dir { get; set; }
        public long size { get; set; }
        public long modified { get; set; }
        public string Kind { get {
            if(dir)return "folder";
            switch(System.IO.Path.GetExtension(name).ToLowerInvariant()){
                case ".zip": case ".rar": case ".7z": case ".tar": case ".gz": return "archive";
                case ".pdf": return "pdf";
                case ".jpg": case ".jpeg": case ".png": case ".gif": case ".svg": case ".webp": return "image";
                case ".doc": case ".docx": case ".xlsx": case ".csv": case ".md": case ".txt": return "document";
                case ".mp3": case ".mp4": case ".mkv": case ".wav": case ".mov": return "media";
                default: return "file";
            }
        } }
        public string SizeLabel { get { return dir ? "Папка" : FormatBytes(size); } }
        public string Tip { get {
            return name + (modified > 0 && modified < 253402300800000L ?
                "\n" + DateTimeOffset.FromUnixTimeMilliseconds(modified).LocalDateTime.ToString("g") : "");
        } }
    }
    static string FormatBytes(long n)
    {
        return n<0 ? "?" : n<1024 ? n+" Б" : n<1048576 ? (n/1024d).ToString("N1")+" КиБ" :
            (n/1048576d).ToString("N1")+" МиБ";
    }
    internal sealed class ManagerJob
    {
        public string id { get; set; }
        public string side { get; set; }
        public string source { get; set; }
        public string current { get; set; }
        public string phase { get; set; }
        public string error { get; set; }
        public long size { get; set; }
        public long bytes { get; set; }
        public long speed { get; set; }
        public long resumed { get; set; }
        public long? eta { get; set; }
        public bool agent { get; set; }
        public bool Active { get { return phase=="paused" || phase=="running" || phase=="queued" || phase=="scanning"; } }
        public double Fraction { get { return phase=="complete" ? 1 : size==0 ? 0 : (double)bytes/size; } }
        public string Title { get { return (agent?"MCP · ":"")+(current??source); } }
        public string Direction { get {return side=="local"?"Этот ПК → Другое устройство":"Другое устройство → Этот ПК";} }
        public string Volume { get {return FormatBytes(bytes)+" из "+FormatBytes(size);} }
        public string Tip { get { return Title+"\n"+FormatBytes(bytes)+" / "+FormatBytes(size)+
            (resumed>0 ? "\nПродолжено с "+FormatBytes(resumed) : "")+"\n"+error; } }
        public string Detail { get {
            if(phase=="running")return Fraction.ToString("P0")+" · "+FormatBytes(speed)+"/с"+(eta.HasValue?" · ≈ "+eta+" с":"");
            return phase=="failed" ? error : phase=="paused" ? "Пауза" : phase=="complete" ? "Готово · "+FormatBytes(bytes) :
                phase=="queued" ? "В очереди" : phase=="scanning" ? "Проверка" : "Отменено";
        } }
    }
    internal sealed class ManagerData
    {
        public DirectoryItem[] entries { get; set; }
        public int? next { get; set; }
        public ManagerJob[] jobs { get; set; }
    }

    sealed class Pane
    {
        public string name, side, path="";
        public int offset, revision;
        public ListBox list;
        public Pane other;
        public string Full(string child) { return path=="" ? child : path+"/"+child; }
    }
    Window managerWindow;
    Pane localPane, remotePane, dragging;
    string managerFolder="", managerConfig;
    int serial, shareRevision;
    bool managerClosing;
    readonly string[] rights={"Read","Write","Rename","Delete"};
    readonly Dictionary<int,Action<Message>> callbacks=new Dictionary<int,Action<Message>>();
    Action<string> dialogAction;
    T M<T>(string id) where T:FrameworkElement { return (T)managerWindow.FindName(id); }
    Button B(string id){return M<Button>(id);}
    void ManagerInfo(string info){M<TextBlock>("Info").Text=info;}
    void Manage(object command, Action<Message> callback=null, bool reportError=false)
    {
        int request=++serial;
        if(callback!=null)callbacks[request]=m=>{
            if(m.info==null || reportError)callback(m);
        };
        Send(new { action="manager",command,request });
    }
    void ResetManager()
    {
        Show(Get<Button>("OpenManager"),false);
        managerClosing=true;
        if(managerWindow!=null)managerWindow.Close();
        managerWindow=null;
        localPane=remotePane=dragging=null;
        managerFolder="";
        managerConfig=null;
        dialogAction=null;
        callbacks.Clear();
    }
    void OpenManager()
    {
        if(managerWindow!=null){managerWindow.Show();managerWindow.Activate();return;}
        using(var stream=Assembly.GetExecutingAssembly().GetManifestResourceStream("Manager.xaml"))
            managerWindow=(Window)XamlReader.Load(stream);
        managerClosing=false;
        managerWindow.Resources.MergedDictionaries.Add(window.Resources);
        managerWindow.Icon=window.Icon;
        var rings=(System.Windows.Shapes.Path)Get<Canvas>("Tunnel").Children[0];
        var logo=new System.Windows.Shapes.Path { Data=rings.Data, StrokeThickness=3 };
        logo.SetResourceReference(System.Windows.Shapes.Shape.StrokeProperty,"Mint");
        M<Canvas>("ManagerLogo").Children.Add(logo);
        if(window.IsVisible)managerWindow.Owner=window;
        managerWindow.Width=Math.Min(managerWindow.Width,SystemParameters.WorkArea.Width);
        managerWindow.Height=Math.Min(managerWindow.Height,SystemParameters.WorkArea.Height);
        managerWindow.Closing+=(s,e)=>{if(!managerClosing){e.Cancel=true;managerWindow.Hide();}};
        localPane=SetupPane("Local","local");
        remotePane=SetupPane("Remote","remote");
        localPane.other=remotePane;remotePane.other=localPane;
        B("SelectRoot").Click+=delegate{
            var current=managerWindow;
            using(var d=new Forms.FolderBrowserDialog{Description="Локальная папка менеджера",ShowNewFolderButton=true}){
                if(d.ShowDialog(this)!=Forms.DialogResult.OK || current!=managerWindow)return;
                managerFolder=d.SelectedPath;
                M<TextBlock>("RootLabel").Text=managerFolder;
                M<TextBlock>("RootLabel").ToolTip=managerFolder;
                ClearGrants();
                PaneButtons(remotePane);
                localPane.path="";localPane.offset=0;
                Share();
            }
        };
        var panel=M<Border>("Security");
        var layout=M<Grid>("Layout");
        var queue=M<Border>("QueuePanel");
        Action fit=()=>{
            bool compact=layout.ActualHeight<640;
            Show(queue,!compact || panel.Visibility!=Visibility.Visible);
            queue.Height=Math.Max(124,Math.Min(216,layout.ActualHeight*.20));
        };
        layout.SizeChanged+=delegate{fit();};
        B("Grants").Click+=delegate{
            Show(panel,panel.Visibility!=Visibility.Visible);
            fit();
        };
        managerWindow.PreviewKeyDown+=(s,e)=>{
            if(e.Key!=Key.Escape)return;
            if(M<Border>("Dialog").Visibility==Visibility.Visible){
                Show(M<Border>("Dialog"),false);
                dialogAction=null;
            }else if(panel.Visibility==Visibility.Visible){
                Show(panel,false);
                fit();
            }
        };
        foreach(string role in new[]{"Peer","Agent"})foreach(string right in rights)
            M<CheckBox>(role+right).Click+=delegate{Share();};
        B("Revoke").Click+=delegate{ClearGrants();Share();};
        B("Config").Click+=delegate{if(managerConfig!=null)CopyText(managerConfig);};
        B("Reject").Click+=delegate{Show(M<Border>("Dialog"),false);dialogAction=null;};
        B("Apply").Click+=delegate{
            Show(M<Border>("Dialog"),false);
            if(dialogAction!=null)dialogAction(M<TextBox>("Input").Text);
            dialogAction=null;
        };
        var jobs=M<ListBox>("Jobs");
        jobs.SelectionChanged+=delegate{JobButtons();};
        B("StopJob").Click+=delegate{ControlJob(true);};
        B("PauseJob").Click+=delegate{ControlJob(false);};
        JobButtons();
        if(window.IsVisible)managerWindow.Show();
        RefreshPane(remotePane);
    }
    void ClearGrants()
    {
        foreach(string role in new[]{"Peer","Agent"})foreach(string right in rights)
            M<CheckBox>(role+right).IsChecked=false;
    }
    string[] Granted(string role){
        return rights.Where(r=>M<CheckBox>(role+r).IsChecked==true).Select(r=>r.ToLowerInvariant()).ToArray();
    }
    void UpdateGrantCount(){
        int count=Granted("Peer").Length+Granted("Agent").Length;
        M<TextBlock>("GrantCount").Text=count>0?"  ·  "+count:"";
    }
    void Share()
    {
        managerConfig=null;
        M<TextBlock>("GrantCount").Text="";
        Show(B("Config"),false);
        if(managerFolder==""){ClearGrants();ManagerInfo("Сначала выберите локальную папку.");return;}
        int rev=++shareRevision;
        Manage(new{op="share",folder=managerFolder,peer=Granted("Peer"),agent=Granted("Agent")},m=>{
            if(rev!=shareRevision)return;
            UpdateGrantCount();
            if(m.mcp!=null){
                managerConfig=json.Serialize(new{mcpServers=new{tunnelManager=m.mcp}});
                Show(B("Config"),true);
            }
            ManagerInfo(managerConfig==null?"Права обновлены.":"Обновите привязку MCP менеджера у агента.");
            RefreshPane(localPane);
        });
    }
    Pane SetupPane(string name,string side)
    {
        var p=new Pane{name=name,side=side,list=M<ListBox>(name+"Files")};
        B(name+"Refresh").Click+=delegate{RefreshPane(p);};
        B(name+"Prev").Click+=delegate{p.offset=Math.Max(0,p.offset-24);RefreshPane(p);};
        B(name+"Next").Click+=delegate{p.offset+=24;RefreshPane(p);};
        B(name+"Up").Click+=delegate{
            p.path=p.path.Contains("/")?p.path.Substring(0,p.path.LastIndexOf('/')):"";
            p.offset=0;RefreshPane(p);
        };
        B(name+"Copy").Click+=delegate{CopySelection(p);};
        B(name+"New").Click+=delegate{Edit(p,"mkdir");};
        B(name+"Rename").Click+=delegate{Edit(p,"rename");};
        B(name+"Delete").Click+=delegate{Edit(p,"delete");};
        p.list.SelectionChanged+=delegate{PaneButtons(p);};
        p.list.MouseDoubleClick+=delegate{EnterFolder(p);};
        p.list.PreviewKeyDown+=(s,e)=>{
            if(e.Key==Key.Enter){EnterFolder(p);e.Handled=true;}
            if(e.Key==Key.F2){Edit(p,"rename");e.Handled=true;}
            if(e.Key==Key.Delete){Edit(p,"delete");e.Handled=true;}
        };
        Point start=new Point();
        p.list.PreviewMouseLeftButtonDown+=(s,e)=>{start=e.GetPosition(p.list);};
        p.list.PreviewMouseMove+=(s,e)=>{
            if(e.LeftButton!=MouseButtonState.Pressed || p.list.SelectedItems.Count==0 || dragging!=null)return;
            var point=e.GetPosition(p.list);
            if(Math.Abs(point.X-start.X)<SystemParameters.MinimumHorizontalDragDistance &&
                Math.Abs(point.Y-start.Y)<SystemParameters.MinimumVerticalDragDistance)return;
            dragging=p;
            try{DragDrop.DoDragDrop(p.list,new DataObject("Tunnel.Selection",name),DragDropEffects.Copy);}
            finally{dragging=null;}
        };
        p.list.DragOver+=(s,e)=>{e.Effects=dragging==p.other?DragDropEffects.Copy:DragDropEffects.None;e.Handled=true;};
        p.list.Drop+=(s,e)=>{if(dragging==p.other)CopySelection(dragging);e.Handled=true;};
        B(name+"Next").IsEnabled=B(name+"Prev").IsEnabled=false;
        PaneButtons(p);
        return p;
    }
    void PaneButtons(Pane p){
        int n=p.list.SelectedItems.Count;
        B(p.name+"New").IsEnabled=p.side!="local" || managerFolder.Length>0;
        B(p.name+"Copy").IsEnabled=n>0 && managerFolder.Length>0;
        Show(M<TextBlock>(p.name+"Empty"),p.list.Items.Count==0);
        Show(M<StackPanel>(p.name+"Pages"),p.offset>0 || B(p.name+"Next").IsEnabled);
        B(p.name+"Rename").IsEnabled=B(p.name+"Delete").IsEnabled=n==1;
        B(p.name+"Up").IsEnabled=p.path!="";
        M<TextBlock>(p.name+"Count").Text=n>0?"Выбрано · "+n:"Элементов · "+p.list.Items.Count;
    }
    void EnterFolder(Pane p){
        var entry=p.list.SelectedItem as DirectoryItem;
        if(entry==null || !entry.dir)return;
        p.path=p.Full(entry.name);p.offset=0;RefreshPane(p);
    }
    void RefreshPane(Pane p)
    {
        if(p.side=="local" && managerFolder.Length==0){
            ManagerInfo("Сначала выберите папку на этом ПК.");
            return;
        }
        int rev=++p.revision;
        p.list.ItemsSource=null;
        var path=M<TextBlock>(p.name+"Path");
        path.Text=p.path==""?"Корневая папка":"/"+p.path;
        path.ToolTip=path.Text;
        M<TextBlock>(p.name+"Empty").Text="Открываю папку…";
        B(p.name+"Next").IsEnabled=false;
        B(p.name+"Prev").IsEnabled=p.offset>0;
        PaneButtons(p);
        Manage(new{op="list",p.side,p.path,start=p.offset},m=>{
            if(rev!=p.revision)return;
            M<TextBlock>(p.name+"Empty").Text=m.info??"Папка пуста";
            if(m.info!=null)return;
            p.list.ItemsSource=m.result.entries.OrderByDescending(x=>x.dir).ThenBy(x=>x.name).ToArray();
            B(p.name+"Next").IsEnabled=m.result.next.HasValue;
            PaneButtons(p);
        },true);
    }
    void CopySelection(Pane p)
    {
        if(managerFolder.Length==0){ManagerInfo("Сначала выберите папку на этом ПК.");return;}
        var paths=p.list.SelectedItems.Cast<DirectoryItem>().Select(row=>p.Full(row.name)).ToArray();
        if(paths.Length==0)return;
        Manage(new{op="copy",p.side,paths,destination=p.other.path},m=>ManagerInfo("В очередь добавлено · "+paths.Length));
    }
    void Edit(Pane p,string op)
    {
        var row=p.list.SelectedItem as DirectoryItem;
        if(op!="mkdir" && (row==null || p.list.SelectedItems.Count!=1))return;
        string original=row==null?"":p.Full(row.name);
        M<TextBlock>("Prompt").Text=op=="mkdir"?"Название папки":op=="rename"?"Новое имя":
            "Удалить /"+original+"? Отменить удаление нельзя.";
        var box=M<TextBox>("Input");
        box.Text=op=="rename"?row.name:"";
        Show(M<Border>("InputBox"),op!="delete");
        Show(M<Border>("Dialog"),true);
        if(op!="delete"){box.Focus();box.SelectAll();}
        dialogAction=value=>{
            object command;
            if(op=="mkdir")command=new{op,p.side,path=p.Full(value)};
            else if(op=="rename")command=new{op,p.side,path=original,name=value};
            else command=new{op,p.side,path=original,confirm=true};
            Manage(command,m=>{ManagerInfo("Готово");RefreshPane(p);});
        };
    }
    void JobButtons(){
        var job=M<ListBox>("Jobs").SelectedItem as ManagerJob;
        bool paused=job!=null&&job.phase=="paused";
        M<TextBlock>("PauseLabel").Text=paused?"Продолжить":"Пауза";
        M<System.Windows.Shapes.Path>("PauseIcon").Data=System.Windows.Media.Geometry.Parse(paused?"M4 2 L16 9 4 16 Z":"M5 2 V16 M13 2 V16");
        B("PauseJob").IsEnabled=B("StopJob").IsEnabled=job!=null && job.Active;
    }
    void ControlJob(bool cancel){
        var job=M<ListBox>("Jobs").SelectedItem as ManagerJob;
        if(job!=null)Manage(new{op=cancel?"cancel":job.phase=="paused"?"resume":"pause",job.id});
    }
    void RenderManager(Message m)
    {
        if(managerWindow==null)return;
        if(m.state=="managerEvent"){
            var box=M<ListBox>("Jobs");
            var old=box.SelectedItem as ManagerJob;
            var previous=box.Items.Cast<ManagerJob>().ToArray();
            var items=m.result.jobs;
            Show(M<TextBlock>("EmptyJobs"),items.Length==0);
            M<TextBlock>("JobCount").Text=items.Length>0?items.Length.ToString():"";
            box.ItemsSource=items;
            box.SelectedItem=items.FirstOrDefault(x=>old!=null && x.id==old.id)??items.FirstOrDefault();
            JobButtons();
            foreach(var job in items.Where(j=>j.phase=="complete" && previous.Any(x=>x.id==j.id&&x.Active)))
                RefreshPane(job.side=="local"?remotePane:localPane);
            return;
        }
        Action<Message> callback;
        callbacks.TryGetValue(m.request,out callback);
        callbacks.Remove(m.request);
        if(m.info!=null)ManagerInfo(m.info);
        if(callback!=null)callback(m);
    }
}
