using System.Collections.Generic;
using System.Linq;
using System.Windows;
using System.Windows.Controls;

namespace PrintHub;

internal sealed class IntakePreview : Window
{
    internal IReadOnlyList<Draft> Selection { get; private set; } = [];

    internal IntakePreview(Draft[] drafts)
    {
        Title = "Предварительный состав заказов";
        Width = 590;
        Height = 450;
        MinWidth = 400;
        MinHeight = 290;
        WindowStartupLocation = WindowStartupLocation.CenterOwner;
        ShowInTaskbar = false;

        var root = new DockPanel { Margin = new Thickness(18) };
        Content = root;
        var heading = new TextBlock
        {
            Text = "Проверьте пути и снимите отметки с ненужных файлов. Исходники не изменяются.",
            TextWrapping = TextWrapping.Wrap, Margin = new Thickness(0, 0, 0, 10),
        };
        DockPanel.SetDock(heading, Dock.Top);
        root.Children.Add(heading);

        var checks = new List<(Draft Draft, CheckBox[] Boxes)>();
        var actions = new WrapPanel { Margin = new Thickness(0, 12, 0, 0) };
        DockPanel.SetDock(actions, Dock.Bottom);
        root.Children.Add(actions);
        void AddButton(string label, bool group = false, bool splitFolders = false, bool isDefault = false)
        {
            var button = new Button { Content = label, Margin = new Thickness(0, 0, 8, 0), IsDefault = isDefault };
            button.Click += (_, _) =>
            {
                var selected = checks.Select(item => item.Draft with
                {
                    SourcePaths = item.Draft.SourcePaths.Where((_, index) => item.Boxes[index].IsChecked == true).ToArray(),
                }).Where(draft => draft.SourcePaths.Count > 0).ToArray();
                if (selected.Length == 0)
                    return;
                Selection = group ? [QueueCoordinator.Group(selected)] : splitFolders ? QueueCoordinator.SplitFolders(selected) : selected;
                DialogResult = true;
            };
            actions.Children.Add(button);
        }
        if (drafts.Length > 1)
        {
            AddButton("Один заказ", group: true);
            AddButton("Раздельно", group: false, isDefault: true);
        }
        else
            AddButton("Сохранить черновик", group: false, isDefault: true);
        if (drafts.Any(draft => draft.FolderRoot is not null && draft.SourcePaths.Count > 1))
            AddButton("По вложенным папкам", splitFolders: true);
        actions.Children.Add(new Button { Content = "Отмена", IsCancel = true });

        var list = new StackPanel();
        root.Children.Add(new ScrollViewer { Content = list, VerticalScrollBarVisibility = ScrollBarVisibility.Auto });
        foreach (var draft in drafts)
        {
            if (draft.FolderRoot is string folder)
                list.Children.Add(new TextBlock { Text = folder, TextWrapping = TextWrapping.Wrap, FontWeight = FontWeights.SemiBold });
            list.Children.Add(new TextBlock { Text = DockWindow.StatusLabel(draft.Status), FontWeight = FontWeights.SemiBold });
            foreach (var issue in draft.Issues)
                list.Children.Add(new TextBlock { Text = issue, TextWrapping = TextWrapping.Wrap });
            var boxes = draft.SourcePaths.Select(path => new CheckBox
            {
                Content = new TextBlock { Text = path, TextWrapping = TextWrapping.Wrap }, IsChecked = true,
                Margin = new Thickness(0, 3, 0, 6),
            }).ToArray();
            foreach (var box in boxes)
                list.Children.Add(box);
            checks.Add((draft, boxes));
        }
    }
}
