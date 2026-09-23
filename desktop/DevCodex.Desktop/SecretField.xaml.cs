using System.Windows;
using System.Windows.Controls;

namespace DevCodex.Desktop;

public partial class SecretField : System.Windows.Controls.UserControl
{
    private bool _syncing;
    private bool _revealed;
    private bool _isEditable = true;

    public SecretField()
    {
        InitializeComponent();
        ApplyEditableState();
    }

    public string Value
    {
        get => _revealed ? VisibleInput.Text : MaskedInput.Password;
        set
        {
            var next = value ?? "";
            _syncing = true;
            MaskedInput.Password = next;
            VisibleInput.Text = next;
            _syncing = false;
        }
    }

    public bool IsEditable
    {
        get => _isEditable;
        set
        {
            _isEditable = value;
            if (IsInitialized) ApplyEditableState();
        }
    }

    private void MaskedInput_PasswordChanged(object sender, RoutedEventArgs e)
    {
        if (_syncing) return;
        _syncing = true;
        VisibleInput.Text = MaskedInput.Password;
        _syncing = false;
    }

    private void VisibleInput_TextChanged(object sender, TextChangedEventArgs e)
    {
        if (_syncing) return;
        _syncing = true;
        MaskedInput.Password = VisibleInput.Text;
        _syncing = false;
    }

    private void RevealButton_Click(object sender, RoutedEventArgs e)
    {
        _revealed = !_revealed;
        _syncing = true;
        if (_revealed)
        {
            VisibleInput.Text = MaskedInput.Password;
            MaskedInput.Visibility = Visibility.Collapsed;
            VisibleInput.Visibility = Visibility.Visible;
            RevealButton.ToolTip = "Hide value";
            if (_isEditable) VisibleInput.Focus();
        }
        else
        {
            MaskedInput.Password = VisibleInput.Text;
            VisibleInput.Visibility = Visibility.Collapsed;
            MaskedInput.Visibility = Visibility.Visible;
            RevealButton.ToolTip = "Show value";
            if (_isEditable) MaskedInput.Focus();
        }
        _syncing = false;
    }

    private void ApplyEditableState()
    {
        MaskedInput.IsHitTestVisible = _isEditable;
        MaskedInput.Focusable = _isEditable;
        VisibleInput.IsReadOnly = !_isEditable;
        VisibleInput.Focusable = _isEditable;
    }
}
