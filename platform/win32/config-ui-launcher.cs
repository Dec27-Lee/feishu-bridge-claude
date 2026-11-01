// Double-click shell for the config page.
//
// All the decisions live in setup/launch-ui.js: this file only finds node and runs it.
// The macOS .app and the Linux .desktop do the same thing, so behaviour stays identical
// on all three platforms.
//
// Keep this file ASCII only: csc reads source using the system code page, so Chinese
// literals turned into mojibake (the same trap the .vbs files hit).
using System;
using System.Diagnostics;
using System.IO;
using System.Windows.Forms;

class ConfigUiLauncher
{
    [STAThread]
    static void Main()
    {
        // The project root is found by walking up until setup/launch-ui.js shows up,
        // not by counting levels: the built exe lives at the project root, but someone
        // may move the whole project, move the exe, or still have an older copy under
        // platform/win32/. Same rule the macOS and Linux shells use.
        string root = AppDomain.CurrentDomain.BaseDirectory;
        while (root != null && !File.Exists(Path.Combine(root, "setup", "launch-ui.js")))
        {
            DirectoryInfo up = Directory.GetParent(root);
            root = up == null ? null : up.FullName;
        }
        if (root == null)
        {
            MessageBox.Show("setup\\launch-ui.js not found.\nPut this exe back into the feishu-bridge-claude folder and try again.",
                "Feishu Bridge Claude", MessageBoxButtons.OK, MessageBoxIcon.Error);
            return;
        }
        string script = Path.Combine(root, "setup", "launch-ui.js");

        try
        {
            ProcessStartInfo psi = new ProcessStartInfo("node", "\"" + script + "\"");
            psi.WorkingDirectory = root;
            psi.UseShellExecute = false;
            psi.CreateNoWindow = true;

            using (Process p = Process.Start(psi))
            {
                if (p == null) throw new Exception("node did not start");
                // Give the page a few seconds so failures can be reported here; if it is
                // still running we just let it be (it detaches itself).
                if (!p.WaitForExit(30000)) return;
                if (p.ExitCode != 0)
                {
                    MessageBox.Show("The config page failed to start.\nSee logs\\launch-ui.log for details.",
                        "Feishu Bridge Claude", MessageBoxButtons.OK, MessageBoxIcon.Error);
                }
            }
        }
        catch (Exception e)
        {
            MessageBox.Show("Node.js was not found or failed to start.\n\n" + e.Message,
                "Feishu Bridge Claude", MessageBoxButtons.OK, MessageBoxIcon.Error);
        }
    }
}
