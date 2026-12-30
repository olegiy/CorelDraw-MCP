using System.Windows;
using System.Windows.Controls;

namespace PrintHub;

internal sealed class ChoiceWindow : Window
{
    internal int Choice { get; private set; } = -1;

    internal ChoiceWindow(Window owner, string title, string? prompt, params string[] choices)
    {
        Owner = owner;
        Title = title;
        WindowStartupLocation = WindowStartupLocation.CenterOwner;
        SizeToContent = SizeToContent.WidthAndHeight;
        ResizeMode = ResizeMode.NoResize;
        ShowInTaskbar = false;
        var content = new StackPanel { Margin = new Thickness(18), MinWidth = 270, MaxWidth = 370 };
        Content = content;
        if (prompt is not null)
            content.Children.Add(new TextBlock { Text = prompt, TextWrapping = TextWrapping.Wrap, Margin = new Thickness(0,0,0,14) });
        var actions = new StackPanel { Orientation = Orientation.Horizontal };
        content.Children.Add(actions);
        for (int i = 0; i < choices.Length; i++)
        {
            int choice = i;
            var button = new Button { Content = choices[i], Margin = new Thickness(0,0,8,0) };
            button.Click += (_, _) => { Choice = choice; DialogResult = true; };
            actions.Children.Add(button);
        }
        actions.Children.Add(new Button { Content = "Отмена", IsCancel = true });
    }
}
